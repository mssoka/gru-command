import { describe, expect, it } from 'vitest';
import { parseBlueprintDocument, type BlueprintDocument } from '../../../src/plans/blueprint-doc.js';
import type { PlanFinding, PlanHelperReader, PlanHelperRun } from '../../../src/plans/challenge.js';
import { PlanClientError } from './plan-client.js';
import {
  challengeAsk,
  challengeRefusal,
  findingLine,
  findingPartGone,
  findingPartName,
  findingPlace,
  foundWords,
  leftWords,
  noRoomWords,
  nothingFoundWords,
  readerStateWords,
  sortedSoFarWords,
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
    done: 'You open it and it already knows what you need. Nobody buys a double for a month, and nobody has to remember what ran out at home before the weekly shop, or which shelf it was on.',
    scope: 'The list.',
  },
  requirements: [{ id: 'R1', text: 'A change shows for the other within a minute, and a second change within a minute too.' }],
  assumptions: [],
  ideas: [{ key: 'expiry', text: 'Remind you before food goes off.' }],
  build: {
    heists: [{ key: 'shared-list', title: 'Shared list', goal: 'One list on both phones.', verify: 'Both phones show it.', covers: ['R1'], after: [], because: null }],
  },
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
  it('says who is reading, or what each reader waits for as GC knows it: starting, a free place, or their turn, behind Perkins\'s reviews only when one is in front', () => {
    const waiting = { reader: 'skeptic', state: 'waiting', waits: null, detail: null, endedAt: null } as const;
    const reading = { ...waiting, state: 'reading' } as const;
    expect([
      workingWords(run([waiting, { ...waiting, reader: 'newcomer' }])),
      workingWords(run([reading, { ...waiting, reader: 'newcomer' }])),
      workingWords(run([reading, { ...reading, reader: 'newcomer' }])),
      workingWords(run([waiting])),
      workingWords(run([{ ...waiting, waits: 'place' }])),
      workingWords(run([{ ...waiting, waits: 'reviews' }, { ...waiting, reader: 'newcomer', waits: 'reviews' }])),
      workingWords(run([{ ...waiting, waits: 'turn' }])),
      workingWords(run([{ ...waiting, waits: 'place' }, { ...waiting, reader: 'newcomer' }, { ...waiting, reader: 'audience', waits: 'place' }])),
    ]).toEqual([
      'The skeptic and someone new are starting', 'The skeptic is reading', 'The skeptic and someone new are reading',
      'The skeptic is starting',
      'The skeptic waits for a free place',
      'The skeptic and someone new wait for their turn behind Perkins\'s reviews',
      'The skeptic waits for their turn',
      'The skeptic and the person it is for wait for a free place, someone new is starting',
    ]);
    // On the reading card, each reader on their own line.
    const ended = (state: PlanHelperReader['state']) => ({ ...waiting, state, endedAt: 't' });
    expect([
      readerStateWords(waiting), readerStateWords({ ...waiting, waits: 'place' }), readerStateWords({ ...waiting, waits: 'reviews' }), readerStateWords({ ...waiting, waits: 'turn' }),
      readerStateWords(reading), readerStateWords(ended('done')), readerStateWords(ended('stopped')), readerStateWords(ended('limit')), readerStateWords(ended('timeout')), readerStateWords(ended('failed')),
    ]).toEqual([
      'Starting', 'Waits for a free place', 'Waits for their turn behind Perkins\'s reviews', 'Waits for their turn',
      'Reading', 'Found nothing that could sink it', 'Stopped', 'Stopped at a usage limit', 'Ran out of time', 'Could not finish',
    ]);
  });

  it('says what each reader brought, how many are left, and who is still at work once everything so far is sorted', () => {
    const waiting = { reader: 'newcomer', state: 'waiting', waits: null, detail: null, endedAt: null } as const;
    const done = { reader: 'skeptic', state: 'done', waits: null, detail: null, endedAt: 't' } as const;
    expect([foundWords('skeptic', 3), foundWords('newcomer', 1), foundWords('audience', 0), leftWords(5)]).toEqual([
      'The skeptic found 3 things to sort.', 'Someone new found 1 thing to sort.', 'The person it is for found nothing that could sink it.', '5 to sort',
    ]);
    expect([
      sortedSoFarWords(run([done, { ...waiting, state: 'reading' }])),
      sortedSoFarWords(run([done, { ...waiting, state: 'reading' }, { ...waiting, reader: 'audience', state: 'reading' }])),
      sortedSoFarWords(run([done, waiting])),
      sortedSoFarWords(run([done, { ...waiting, waits: 'turn' }])),
      sortedSoFarWords(run([done, { ...waiting, waits: 'place' }, { ...waiting, reader: 'audience', waits: 'reviews' }])),
    ]).toEqual([
      'Sorted so far. Someone new is still reading.',
      'Sorted so far. Someone new and the person it is for are still reading.',
      'Sorted so far. Someone new is still starting.',
      'Sorted so far. Someone new still waits for their turn.',
      'Sorted so far. Someone new still waits for a free place, the person it is for still waits for their turn behind Perkins\'s reviews.',
    ]);
  });

  it('names the readers that finished and found nothing, and no more than that', () => {
    const done = (reader: 'skeptic' | 'newcomer' | 'audience') => ({ reader, state: 'done', waits: null, detail: null, endedAt: 't' }) as const;
    const one = { id: 'F1', reader: 'newcomer', weight: 'look', says: 'Hm.', sorted: null, on: { part: 'section', key: 'who', quote: null, occurrence: null } } as const;
    expect([
      nothingFoundWords(run([done('skeptic')])),
      nothingFoundWords(run([done('skeptic'), done('newcomer'), { ...done('audience'), state: 'limit' }])),
      nothingFoundWords({ ...run([done('skeptic'), done('newcomer')]), findings: [one] }),
      nothingFoundWords({ ...run([done('newcomer')]), findings: [one] }),
    ]).toEqual(['The skeptic found nothing that could sink it.', 'The skeptic and someone new found nothing that could sink it.', 'The skeptic found nothing that could sink it.', null]);
  });

  it('says what each reader that did not finish ran into and what to do, in plain words, and nothing for one that finished or that the owner stopped', () => {
    const ended = (state: 'limit' | 'timeout' | 'failed' | 'done' | 'stopped', detail: string | null, reader: 'skeptic' | 'newcomer' = 'skeptic') => ({ reader, state, waits: null, detail, endedAt: 't' });
    expect(readerTrouble(run([ended('limit', 'the limit resets in about two hours'), ended('limit', null, 'newcomer')]))).toEqual([
      'The skeptic stopped at a usage limit (the limit resets in about two hours). Challenge it again once the limit resets.',
      'Someone new stopped at a usage limit. Challenge it again once the limit resets.',
    ]);
    // A failure's raw words stay in GC's log; the page says what to do.
    expect(readerTrouble(run([ended('timeout', null), ended('failed', 'Error: socket hang up at TLSSocket.onConnectEnd', 'newcomer')]))).toEqual([
      'The skeptic ran out of time: they did not send their findings in time. Challenge it again when you are ready.',
      'Someone new could not finish. Challenge it again; if it fails again, GC\'s log says why.',
    ]);
    // A restart of GC, or archiving, says so; the owner's own Stop says nothing.
    expect(readerTrouble(run([ended('stopped', 'GC restarted while they were reading'), ended('stopped', 'GC restarted before they could start', 'newcomer')]))).toEqual([
      'The skeptic stopped: GC restarted while they were reading. Challenge it again when you are ready.',
      'Someone new stopped: GC restarted before they could start. Challenge it again when you are ready.',
    ]);
    expect(readerTrouble(run([ended('stopped', 'the plan was archived'), ended('failed', 'x', 'newcomer')]), false)).toEqual([
      'The skeptic stopped: the plan was archived.', 'Someone new could not finish.',
    ]);
    expect(readerTrouble(run([ended('done', null), ended('stopped', null, 'newcomer')]))).toEqual([]);
  });

  it('says a refusal in the page\'s words, never an id it does not show', () => {
    const refused = (code: string, message: string): string => challengeRefusal(new PlanClientError(code, message));
    expect([
      refused('finding_sorted', 'finding F1 is sorted already: it is note N3'),
      refused('helper_busy', 'Challenge H1 is still reading version 2: stop it, or wait for its findings'),
      refused('helper_ended', 'Challenge H1 has ended: what its readers found is kept'),
      refused('notes_full', '20 notes wait in the tray, as many as it holds: send them to Margo first'),
      refused('notes_full', 'plan "plan-0123456789ab" has 40 open notes, as many as a plan holds at once: there is room again once Margo closes some'),
      refused('plan_unreachable', 'Failed to fetch'),
    ]).toEqual([
      'This one was sorted already, in another window.',
      'A Challenge is still reading: wait for what it finds, or stop it.',
      'That Challenge has ended already: what its readers found is kept.',
      'Your notes hold 20, as many as they can: send them to Margo first.',
      'This plan holds 40 open notes, as many as it can: there is room again once Margo closes some.',
      'GC did not answer. Check the connection and try again.',
    ]);
  });

  it('says when the tray or the plan has no room for one more note, as GC refuses one', () => {
    const notes = (drafts: number, sent: number): readonly { readonly status: string }[] => [
      ...Array.from({ length: drafts }, () => ({ status: 'draft' })), ...Array.from({ length: sent }, () => ({ status: 'sent' })), { status: 'closed' },
    ];
    expect([noRoomWords(notes(19, 20)), noRoomWords(notes(20, 0)), noRoomWords(notes(10, 30))]).toEqual([
      null, 'Your notes hold 20, as many as they can: send them to Margo first.', 'This plan holds 40 open notes, as many as it can: there is room again once Margo closes some.',
    ]);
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
  it('shows its words on their line of the latest version, whole, or cut to a readable length around them when the line is long, at the time it names', () => {
    expect(findingLine(doc, finding({ quote: 'Nobody buys a double', occurrence: 1 }))).toEqual({
      before: 'You open it and it already knows what you need. ',
      words: 'Nobody buys a double',
      after: ' for a month, and nobody has to remember what ran out at…',
    });
    // A line of 87 characters is shown whole.
    expect(findingLine(doc, finding({ part: 'requirement', key: 'R1', quote: 'within a minute', occurrence: 2 }))).toEqual({
      before: 'A change shows for the other within a minute, and a second change ',
      words: 'within a minute',
      after: ' too.',
    });
  });

  it('names the part a quoted finding is in, as the Blueprint titles it', () => {
    expect([
      findingPartName(doc, finding({ part: 'idea', key: 'expiry', quote: 'goes off' })),
      findingPartName(doc, finding({ part: 'requirement', key: 'R1', quote: 'within' })),
      findingPartName(doc, finding({ part: 'heist', key: 'shared-list', quote: 'both' })),
      findingPartName(doc, finding({ quote: 'Nobody' })),
    ]).toEqual(['Ideas for later', 'Requirement R1', 'Build plan · Shared list', 'What done looks like']);
    expect([findingPartGone(doc, finding({})), findingPartGone(doc, finding({ part: 'requirement', key: 'R9' })), findingPartGone(null, finding({}))]).toEqual([false, true, true]);
  });

  it('says where it is instead when it is on a part as a whole, or the latest version no longer has its words or its part', () => {
    expect([findingLine(doc, finding({})), findingLine(doc, finding({ quote: 'gone words', occurrence: 1 })), findingLine(null, finding({ quote: 'Nobody', occurrence: 1 }))]).toEqual([null, null, null]);
    expect([
      findingPlace(doc, finding({})),
      findingPlace(doc, finding({ quote: 'gone words', occurrence: 1 })),
      findingPlace(doc, finding({ part: 'requirement', key: 'R9', quote: null })),
      findingPlace(doc, finding({ part: 'requirement', key: 'R1', quote: null })),
    ]).toEqual([
      'About What done looks like as a whole.',
      'About “gone words” in What done looks like, words the latest version no longer has there.',
      'About Requirement R9, which the latest version no longer has.',
      // A requirement is named by its id: its words say which it is.
      'About Requirement R1 as a whole: “A change shows for the other within a minute, and a second change within a minute too.”',
    ]);
    expect([findingPlace(doc, finding({ part: 'assumption', key: 'gone' })), findingPlace(null, finding({}))]).toEqual([
      'About an assumption the latest version no longer has.', 'About What done looks like, which the latest version no longer has.',
    ]);
  });
});
