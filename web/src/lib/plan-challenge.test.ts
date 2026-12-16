import { describe, expect, it } from 'vitest';
import { parseBlueprintDocument, type BlueprintDocument } from '../../../src/plans/blueprint-doc.js';
import type { PlanFinding, PlanHelperRun } from '../../../src/plans/challenge.js';
import {
  challengeAsk,
  findingLine,
  findingPlace,
  nothingFoundWords,
  readerList,
  readerName,
  readersFor,
  readerTrouble,
  sortedWords,
  toSortWords,
  unreadableRunWords,
  workingWords,
} from './plan-challenge.js';
import type { PlanViewQuestionJson } from './plan-client.js';

/**
 * Challenge's words on the page (#693 phase 4, docs/PLAN-ROOM.md
 * "Challenge"): who reads and what it costs, said before it starts; readers
 * at work; the line a finding is about; what a reader that did not finish
 * says; and the counts.
 */

const doc: BlueprintDocument = parseBlueprintDocument({
  sections: {
    what: 'A shared list.',
    who: 'Two people.',
    done: 'You open it and it already knows what you need. Nobody buys a double for a month, and nobody has to remember what ran out at home before the weekly shop.',
    scope: 'The list.',
  },
  requirements: [{ id: 'R1', text: 'A change shows for the other within a minute, and a second change within a minute too.' }],
  assumptions: [],
  ideas: [],
}, { previous: null, cards: [] });

const finding = (on: Partial<PlanFinding['on']>, more: Partial<PlanFinding> = {}): PlanFinding => ({
  id: 'F1', reader: 'skeptic', weight: 'sink', says: 'Hm.', sorted: null,
  on: { part: 'section', key: 'done', quote: null, occurrence: null, ...on }, ...more,
});

const stakes = (optionId: string | null): readonly PlanViewQuestionJson[] => [{
  key: 'stakes', status: optionId === null ? 'open' : 'answered', answer: optionId === null ? null : { kind: 'option', optionId },
} as unknown as PlanViewQuestionJson];

const run = (readers: PlanHelperRun['readers']): PlanHelperRun => ({ id: 'H1', kind: 'challenge', revision: 3, startedAt: 't', readers, findings: [], running: true });

describe('plan challenge: who reads, and what it costs', () => {
  it('asks as many readers as the stakes card was answered for, one while it is not', () => {
    expect([readersFor([]), readersFor(stakes(null)), readersFor(stakes('hobby')), readersFor(stakes('internal')), readersFor(stakes('launch'))]).toEqual([
      ['skeptic'], ['skeptic'], ['skeptic'], ['skeptic', 'newcomer'], ['skeptic', 'newcomer', 'audience'],
    ]);
  });

  it('names them in a sentence, and says what pressing Start does and costs before it is pressed', () => {
    expect([readerList(['skeptic']), readerList(['skeptic', 'newcomer']), readerList(['skeptic', 'newcomer', 'audience'])]).toEqual([
      'The skeptic', 'The skeptic and someone new', 'The skeptic, someone new and the person it is for',
    ]);
    const lines = (ask: ReturnType<typeof challengeAsk>): readonly string[] => ask.readers.map((line) => `${line.name}${line.rest}`);
    expect([lines(challengeAsk(['skeptic'], 3)), challengeAsk(['skeptic'], 3).cost]).toEqual([
      ['The skeptic looks for what could go wrong in version 3.'],
      'It uses the same account as Margo, about as much as one review of a pull request, and takes a few minutes (a reader stops at 8).',
    ]);
    // More readers: each in one short line with what they look for; the first names the version.
    expect([lines(challengeAsk(['skeptic', 'newcomer', 'audience'], 4)), challengeAsk(['skeptic', 'newcomer'], 4).cost]).toEqual([
      [
        'The skeptic looks for what could go wrong in version 4.',
        'Someone new looks for what only the people who planned it would know.',
        'The person it is for looks for what they would miss or trip over.',
      ],
      'It uses the same account as Margo, about as much as two reviews of a pull request, and takes a few minutes (a reader stops at 8).',
    ]);
  });
});

describe('plan challenge: a run', () => {
  it('says who is reading, or who waits for a turn', () => {
    const waiting = { reader: 'skeptic', state: 'waiting', detail: null, endedAt: null } as const;
    const reading = { ...waiting, state: 'reading' } as const;
    expect([
      workingWords(run([waiting, { ...waiting, reader: 'newcomer' }])),
      workingWords(run([reading, { ...waiting, reader: 'newcomer' }])),
      workingWords(run([reading, { ...reading, reader: 'newcomer' }])),
      workingWords(run([waiting])),
    ]).toEqual(['The skeptic and someone new wait for a turn', 'The skeptic is reading', 'The skeptic and someone new are reading', 'The skeptic waits for a turn']);
  });

  it('names the readers that finished and found nothing, and no more than that', () => {
    const done = (reader: 'skeptic' | 'newcomer' | 'audience') => ({ reader, state: 'done', detail: null, endedAt: 't' }) as const;
    const one = { id: 'F1', reader: 'newcomer', weight: 'look', says: 'Hm.', sorted: null, on: { part: 'section', key: 'who', quote: null, occurrence: null } } as const;
    expect([
      nothingFoundWords(run([done('skeptic')])),
      nothingFoundWords(run([done('skeptic'), done('newcomer'), { ...done('audience'), state: 'limit' }])),
      nothingFoundWords({ ...run([done('skeptic'), done('newcomer')]), findings: [one] }),
      nothingFoundWords({ ...run([done('newcomer')]), findings: [one] }),
    ]).toEqual(['The skeptic found nothing that could sink it.', 'The skeptic and someone new found nothing that could sink it.', 'The skeptic found nothing that could sink it.', null]);
  });

  it('says what each reader that did not finish ran into, and nothing for one that finished or was stopped', () => {
    const ended = (state: 'limit' | 'timeout' | 'failed' | 'done' | 'stopped', detail: string | null, reader: 'skeptic' | 'newcomer' = 'skeptic') => ({ reader, state, detail, endedAt: 't' });
    expect(readerTrouble(run([ended('limit', 'the limit resets in about two hours'), ended('limit', null, 'newcomer')]))).toEqual([
      'The skeptic stopped at a usage limit (the limit resets in about two hours). Challenge it again once the limit resets.',
      'Someone new stopped at a usage limit. Challenge it again once the limit resets.',
    ]);
    expect(readerTrouble(run([ended('timeout', null), ended('failed', 'the session ended early', 'newcomer')]))).toEqual([
      'The skeptic ran out of time: it did not send its findings in time.',
      'Someone new could not finish: the session ended early.',
    ]);
    expect(readerTrouble(run([ended('done', null), ended('stopped', null, 'newcomer')]))).toEqual([]);
  });

  it('counts what waits, how it was sorted, and runs this version cannot read', () => {
    expect([toSortWords(3), sortedWords(1, 2), sortedWords(2, 0)]).toEqual([
      'Challenge · 3 to sort', '1 with your notes, not sent yet · 2 not a problem', '2 with your notes, not sent yet',
    ]);
    expect([unreadableRunWords(0), unreadableRunWords(1), unreadableRunWords(2)]).toEqual([
      null, 'One Challenge can\'t be read by this version of Gru Command.', '2 Challenges can\'t be read by this version of Gru Command.',
    ]);
    expect([readerName('newcomer'), readerName('critic')]).toEqual(['Someone new', 'A Challenge reader']);
  });
});

describe('plan challenge: what a finding is about', () => {
  it('shows its words on their line of the latest version, cut to a readable length around them, at the time it names', () => {
    expect(findingLine(doc, finding({ quote: 'Nobody buys a double', occurrence: 1 }))).toEqual({
      before: 'You open it and it already knows what you need. ',
      words: 'Nobody buys a double',
      after: ' for a month, and nobody has to remember what ran out at…',
    });
    expect(findingLine(doc, finding({ part: 'requirement', key: 'R1', quote: 'within a minute', occurrence: 2 }))).toEqual({
      before: '…shows for the other within a minute, and a second change ',
      words: 'within a minute',
      after: ' too.',
    });
  });

  it('says where it is instead when it is on a part as a whole, or the latest version no longer has its words or its part', () => {
    expect([findingLine(doc, finding({})), findingLine(doc, finding({ quote: 'gone words', occurrence: 1 })), findingLine(null, finding({ quote: 'Nobody', occurrence: 1 }))]).toEqual([null, null, null]);
    expect([
      findingPlace(doc, finding({})),
      findingPlace(doc, finding({ quote: 'gone words', occurrence: 1 })),
      findingPlace(doc, finding({ part: 'requirement', key: 'R9', quote: null })),
    ]).toEqual([
      'About What done looks like as a whole.',
      'About “gone words” in What done looks like, words the latest version no longer has there.',
      'About Requirement R9, which the latest version no longer has.',
    ]);
    expect([findingPlace(doc, finding({ part: 'assumption', key: 'gone' })), findingPlace(null, finding({}))]).toEqual([
      'About an assumption the latest version no longer has.', 'About What done looks like, which the latest version no longer has.',
    ]);
  });
});
