import { describe, expect, it } from 'vitest';
import {
  PlanDeckError,
  actionRefused,
  answerSaved,
  askSent,
  beginAction,
  cancelChange,
  choicesOf,
  chooseNumber,
  choose,
  createDeck,
  deckKeyCommand,
  deckOrder,
  deckPlaces,
  deckScreen,
  describeAnswer,
  draftFor,
  jumpTo,
  mergeQuestions,
  parkSaved,
  pendingAnswer,
  refusalLine,
  selectedChoice,
  setNote,
  setWords,
  skipGone,
  stampFor,
  startChange,
  yourCallAnswer,
  type PlanCardJson,
  type PlanDeckState,
  type PlanQuestionJson,
} from './plan-deck.js';

/**
 * The question deck's state (#693): the open cards in deck order, Margo's
 * pick pre-selected, the keys, park order, Change, merging the page's cards
 * in without moving the owner, and what a refused handler leaves behind.
 */

const OPTIONS_CARD: PlanCardJson = {
  kind: 'options',
  question: 'Where does the list live?',
  context: 'Both of you need the same list on two phones.',
  tag: 'hard to undo later',
  options: [
    { id: 'shared', label: 'A shared account', consequence: 'Both phones always agree. Needs a small server.' },
    { id: 'local', label: 'On each phone', consequence: 'No server. The list can be hours out of date.' },
    { id: 'paper', label: 'On the fridge', consequence: 'No phones at all.' },
  ],
  recommendedOption: 'shared',
  recommendation: 'A shared account: the only one that keeps both phones in step.',
  keep: null,
};

const KEEP_CARD: PlanCardJson = {
  kind: 'keep',
  question: 'Keep it as a web app?',
  context: 'No app store, and it works on both your phones today.',
  tag: null,
  options: [],
  recommendedOption: null,
  recommendation: null,
  keep: 'A web app',
};

const OPEN_CARD: PlanCardJson = {
  kind: 'open',
  question: 'Is there anything this must never do?',
  context: 'One line is enough.',
  tag: 'in your words',
  options: [],
  recommendedOption: null,
  recommendation: null,
  keep: null,
};

function question(key: string, seq: number, card: PlanCardJson, extra: Partial<PlanQuestionJson> = {}): PlanQuestionJson {
  return {
    planId: 'plan-0123456789ab',
    key,
    seq,
    status: 'open',
    cardRevision: 1,
    card,
    answer: null,
    note: null,
    answeredBy: null,
    askedAt: `2026-12-15T10:00:0${seq}.000Z`,
    answeredAt: null,
    parkedAt: null,
    ...extra,
  };
}

const DATA = question('data-storage', 1, OPTIONS_CARD);
const WEB = question('web-app', 2, KEEP_CARD);
const NEVER = question('never', 3, OPEN_CARD);

const keys = (state: PlanDeckState): readonly string[] => deckOrder(state).map((entry) => entry.key);

function shownKey(state: PlanDeckState): string | null {
  const screen = deckScreen(state);
  return screen.kind === 'card' ? screen.question.key : null;
}

function shown(state: PlanDeckState): PlanQuestionJson {
  const screen = deckScreen(state);
  if (screen.kind !== 'card') throw new Error('expected a card on screen');
  return screen.question;
}

/** Answer the card on screen as "Lock it in" would, and record it. */
function lockIn(state: PlanDeckState): PlanDeckState {
  const pending = pendingAnswer(state);
  if (!pending.ok) throw new Error(pending.problem);
  const card = shown(state);
  return answerSaved(beginAction(state, card.key, 'answer'), card, pending.answer, pending.note);
}

function park(state: PlanDeckState): PlanDeckState {
  const card = shown(state);
  return parkSaved(beginAction(state, card.key, 'park'), card);
}

describe('deck order', () => {
  it('holds the open cards in asking order and shows the first', () => {
    const state = createDeck([NEVER, WEB, DATA]);
    expect(keys(state)).toEqual(['data-storage', 'web-app', 'never']);
    expect(shownKey(state)).toBe('data-storage');
    const screen = deckScreen(state);
    expect(screen.kind === 'card' && [screen.position, screen.total, screen.last]).toEqual([1, 3, false]);
  });

  it('leaves answered and withdrawn cards out', () => {
    const state = createDeck([
      { ...DATA, status: 'answered', answer: { kind: 'option', optionId: 'local' }, answeredBy: 'owner' },
      { ...WEB, status: 'withdrawn' },
      NEVER,
    ]);
    expect(keys(state)).toEqual(['never']);
    const screen = deckScreen(state);
    expect(screen.kind === 'card' && screen.last).toBe(true);
  });

  it('puts cards parked earlier at the back, the oldest park first', () => {
    const state = createDeck([
      { ...DATA, parkedAt: '2026-12-15T11:00:00.000Z' },
      { ...WEB, parkedAt: '2026-12-15T10:30:00.000Z' },
      NEVER,
    ]);
    expect(keys(state)).toEqual(['never', 'web-app', 'data-storage']);
  });

  it('shows the end screen when nothing is open', () => {
    expect(deckScreen(createDeck([])).kind).toBe('end');
  });

  it('opens at the card it is asked to (a step\'s card in the Blueprint), waiting or answered, and refuses a key that is no card it holds', () => {
    const answered = { ...DATA, status: 'answered' as const, answer: { kind: 'option' as const, optionId: 'local' }, answeredBy: 'owner' as const };
    expect(shownKey(createDeck([NEVER, WEB, DATA], {}, {}, 'never'))).toBe('never');
    const atAnswered = createDeck([answered, WEB, NEVER], {}, {}, 'data-storage');
    expect(shownKey(atAnswered)).toBe('data-storage');
    expect(deckScreen(atAnswered).kind).toBe('card');
    expect(() => createDeck([NEVER], {}, {}, 'nothing')).toThrow('createDeck: startAt "nothing" is not a card the deck holds (one that waits or is answered)');
    // A withdrawn card is no longer in the deck.
    expect(() => createDeck([{ ...WEB, status: 'withdrawn' }, NEVER], {}, {}, WEB.key)).toThrow(`startAt "${WEB.key}" is not a card the deck holds`);
  });
});

describe('opened at an answered card', () => {
  it('opens to change it, filled in as answered, with the cards that wait after it', () => {
    const answered = { ...DATA, status: 'answered' as const, answer: { kind: 'option' as const, optionId: 'local' }, answeredBy: 'owner' as const, note: 'no server' };
    const state = createDeck([answered, WEB, NEVER], {}, {}, 'data-storage');
    expect(state.editing).toBe('data-storage');
    expect(state.drafts['data-storage']).toMatchObject({ choice: 'local', note: 'no server' });
    expect(deckScreen(state)).toMatchObject({ kind: 'card', mode: 'change', gone: null, question: { key: 'data-storage' } });
    // Keep my answer: on to the first card that waits.
    const kept = cancelChange(state);
    expect(kept.editing).toBeNull();
    expect(shownKey(kept)).toBe('web-app');
    // Nothing waits: Keep my answer ends the sitting with no answers.
    const alone = cancelChange(createDeck([answered], {}, {}, 'data-storage'));
    expect(deckScreen(alone)).toEqual({ kind: 'end', answers: [] });
  });

  it('keeps what the owner changed in an earlier sitting on the card as it reads now, and drops the card\'s old line', () => {
    const answered = { ...DATA, status: 'answered' as const, answer: { kind: 'option' as const, optionId: 'local' }, answeredBy: 'owner' as const, note: 'no server' };
    // Change my answer, pick another way and add a note, close the deck without Lock it in.
    const first = setNote(chooseNumber(createDeck([answered, WEB], {}, {}, 'data-storage'), 1), 'ask my partner');
    expect(first.drafts['data-storage']).toMatchObject({ choice: 'shared', note: 'ask my partner' });
    // Change my answer again: the pick and the note are still there.
    const again = createDeck([answered, WEB], first.drafts, { 'data-storage': { tone: 'info', text: 'Saved.', code: null, cardRevision: 1 } }, 'data-storage');
    expect(again.drafts['data-storage']).toMatchObject({ choice: 'shared', note: 'ask my partner' });
    expect(again.notices['data-storage']).toBeUndefined();
    // A pick made when the card read otherwise gives way to the answer as it stands; the note stays.
    const reworded = { ...answered, cardRevision: 2 };
    expect(createDeck([reworded, WEB], first.drafts, {}, 'data-storage').drafts['data-storage']).toMatchObject({ choice: 'local', note: 'ask my partner', cardRevision: 2 });
  });

  it('drops a draft made before Margo recorded the answer, and opens filled in from the answer on record', () => {
    // The owner picks a way on the card while it waits, and closes the deck.
    const before = chooseNumber(createDeck([DATA, WEB]), 1);
    expect(before.drafts['data-storage']).toMatchObject({ choice: 'shared' });
    // Margo records "local" from the conversation; Change my answer opens on it, not on the stale pick.
    const recorded = { ...DATA, status: 'answered' as const, answer: { kind: 'option' as const, optionId: 'local' }, answeredBy: 'planner' as const, answeredAt: '2026-12-16T10:00:00.000Z', note: null };
    expect(createDeck([recorded, WEB], before.drafts, {}, 'data-storage').drafts['data-storage']).toMatchObject({ choice: 'local', note: '' });
    // A change started on an answer that has since been recorded anew is dropped too.
    const changing = chooseNumber(createDeck([recorded, WEB], {}, {}, 'data-storage'), 1);
    const anew = { ...recorded, answer: { kind: 'option' as const, optionId: 'paper' }, answeredAt: '2026-12-16T11:00:00.000Z' };
    expect(createDeck([anew, WEB], changing.drafts, {}, 'data-storage').drafts['data-storage']).toMatchObject({ choice: 'paper' });
    // One made while changing this answer is kept.
    expect(createDeck([recorded, WEB], changing.drafts, {}, 'data-storage').drafts['data-storage']).toMatchObject({ choice: 'shared' });
  });
});

describe("Margo's pick is pre-selected", () => {
  it('on an options card her pick is the selection, and locking it in sends it', () => {
    const state = createDeck([DATA]);
    expect(selectedChoice(DATA, draftFor(state, DATA))).toBe('shared');
    expect(pendingAnswer(state)).toEqual({ ok: true, answer: { kind: 'option', optionId: 'shared' }, note: null });
    const lastPick = { ...DATA, card: { ...OPTIONS_CARD, recommendedOption: 'paper' } };
    expect(pendingAnswer(createDeck([lastPick]))).toEqual({ ok: true, answer: { kind: 'option', optionId: 'paper' }, note: null });
  });

  it('on a keep card "keep" is the selection', () => {
    const state = createDeck([WEB]);
    expect(selectedChoice(WEB, draftFor(state, WEB))).toBe('keep');
    expect(pendingAnswer(state)).toEqual({ ok: true, answer: { kind: 'keep' }, note: null });
  });

  it('an open card has nothing selected and needs the owner\'s words', () => {
    const state = createDeck([NEVER]);
    expect(selectedChoice(NEVER, draftFor(state, NEVER))).toBeNull();
    expect(pendingAnswer(state)).toEqual({ ok: false, problem: 'Write your answer first, or leave it to Margo.' });
    expect(pendingAnswer(setWords(state, '  never share the list  '))).toEqual({
      ok: true, answer: { kind: 'text', text: 'never share the list' }, note: null,
    });
  });

  it('follows a reworded pick until the owner chooses, then keeps the owner\'s choice', () => {
    const reworded = { ...DATA, cardRevision: 2, card: { ...OPTIONS_CARD, recommendedOption: 'local' } };
    const untouched = mergeQuestions(createDeck([DATA]), [reworded]);
    expect(selectedChoice(reworded, draftFor(untouched, reworded))).toBe('local');
    const chosen = mergeQuestions(choose(createDeck([DATA]), 'paper'), [reworded]);
    expect(selectedChoice(reworded, draftFor(chosen, reworded))).toBe('paper');
  });

  it('falls back to her pick when the owner\'s choice is reworded away', () => {
    const fewer = { ...DATA, cardRevision: 2, card: { ...OPTIONS_CARD, options: OPTIONS_CARD.options.slice(0, 2) } };
    const state = mergeQuestions(choose(createDeck([DATA]), 'paper'), [fewer]);
    expect(pendingAnswer(state)).toEqual({ ok: true, answer: { kind: 'option', optionId: 'shared' }, note: null });
  });
});

describe('keys', () => {
  it('1–3 choose the options shown; a number past them does nothing', () => {
    const state = createDeck([DATA]);
    expect(deckKeyCommand(state, '1')).toEqual({ kind: 'choose', number: 1 });
    expect(deckKeyCommand(state, '3')).toEqual({ kind: 'choose', number: 3 });
    expect(deckKeyCommand(state, '4')).toBeNull();
    expect(pendingAnswer(chooseNumber(state, 2))).toEqual({ ok: true, answer: { kind: 'option', optionId: 'local' }, note: null });
    expect(chooseNumber(state, 4)).toBe(state);
  });

  it('on a keep card 1 keeps and 2 changes', () => {
    const state = createDeck([WEB]);
    expect(deckKeyCommand(state, '2')).toEqual({ kind: 'choose', number: 2 });
    expect(deckKeyCommand(state, '3')).toBeNull();
    const changing = chooseNumber(state, 2);
    expect(selectedChoice(WEB, draftFor(changing, WEB))).toBe('change');
    expect(pendingAnswer(changing)).toEqual({ ok: false, problem: "Say what to change it to, or keep Margo's." });
    expect(pendingAnswer(setWords(changing, 'a real iPhone app'))).toEqual({
      ok: true, answer: { kind: 'change', text: 'a real iPhone app' }, note: null,
    });
    expect(pendingAnswer(chooseNumber(changing, 1))).toEqual({ ok: true, answer: { kind: 'keep' }, note: null });
  });

  it('an open card takes no number keys', () => {
    expect(deckKeyCommand(createDeck([NEVER]), '1')).toBeNull();
  });

  it('Enter locks it in, C opens the box, M hands it to Margo, either case', () => {
    const state = createDeck([DATA]);
    expect(deckKeyCommand(state, 'Enter')).toEqual({ kind: 'lock' });
    expect(deckKeyCommand(state, 'c')).toEqual({ kind: 'box' });
    expect(deckKeyCommand(state, 'C')).toEqual({ kind: 'box' });
    expect(deckKeyCommand(state, 'm')).toEqual({ kind: 'your-call' });
    expect(deckKeyCommand(state, 'M')).toEqual({ kind: 'your-call' });
    expect(deckKeyCommand(state, 'x')).toBeNull();
  });

  it('takes no keys while a handler runs, nor on the end screen', () => {
    expect(deckKeyCommand(beginAction(createDeck([DATA]), 'data-storage', 'answer'), 'Enter')).toBeNull();
    expect(deckKeyCommand(createDeck([]), 'Enter')).toBeNull();
  });

  it('on a card that was taken back, Enter moves on and M does nothing', () => {
    const state = mergeQuestions(createDeck([DATA, WEB]), [{ ...DATA, status: 'withdrawn' }, WEB]);
    expect(deckKeyCommand(state, 'Enter')).toEqual({ kind: 'next' });
    expect(deckKeyCommand(state, 'm')).toBeNull();
    expect(deckKeyCommand(state, '1')).toBeNull();
  });
});

describe('the note and "Your call, Margo"', () => {
  it('the box\'s words go with the answer as its note, trimmed', () => {
    const state = setNote(createDeck([DATA]), '  only if it stays cheap ');
    expect(pendingAnswer(state)).toEqual({ ok: true, answer: { kind: 'option', optionId: 'shared' }, note: 'only if it stays cheap' });
    expect(yourCallAnswer(state)).toEqual({ ok: true, answer: { kind: 'your-call' }, note: 'only if it stays cheap' });
  });

  it('on an open card the box only asks, so it is never a note', () => {
    const state = setNote(setWords(createDeck([NEVER]), 'never sell it'), 'what do you mean by never?');
    expect(pendingAnswer(state)).toEqual({ ok: true, answer: { kind: 'text', text: 'never sell it' }, note: null });
    expect(yourCallAnswer(state)).toEqual({ ok: true, answer: { kind: 'your-call' }, note: null });
  });

  it('asking empties the box and leaves the card open with a line', () => {
    const typed = setNote(createDeck([DATA, WEB]), 'what does the server cost?');
    const asked = askSent(beginAction(typed, 'data-storage', 'ask'), DATA, 'what does the server cost?');
    expect(shownKey(asked)).toBe('data-storage');
    expect(asked.busy).toBeNull();
    expect(draftFor(asked, DATA).note).toBe('');
    expect(asked.notices['data-storage']?.text).toBe('You asked Margo: “what does the server cost?” She answers in the conversation; this card stays open.');
    expect(asked.answeredHere).toEqual([]);
  });
});

describe('answering moves the deck on', () => {
  it('records the answer of this sitting and shows the next card', () => {
    const state = lockIn(setNote(createDeck([DATA, WEB, NEVER]), 'cheap please'));
    expect(shownKey(state)).toBe('web-app');
    expect(keys(state)).toEqual(['web-app', 'never']);
    expect(state.answeredHere).toEqual([{ key: 'data-storage', question: DATA, answer: { kind: 'option', optionId: 'shared' }, note: 'cheap please' }]);
    expect(state.drafts['data-storage']).toBeUndefined();
    const screen = deckScreen(state);
    expect(screen.kind === 'card' && [screen.position, screen.total]).toEqual([2, 3]);
  });

  it('ends on the end screen listing every answer of the sitting', () => {
    let state = createDeck([DATA, WEB, NEVER]);
    state = lockIn(state);
    state = lockIn(state);
    state = lockIn(setWords(state, 'never sell it'));
    const screen = deckScreen(state);
    expect(screen.kind).toBe('end');
    expect(screen.kind === 'end' && screen.answers.map((entry) => describeAnswer(entry.question.card, entry.answer))).toEqual([
      'A shared account', 'A web app · kept', 'never sell it',
    ]);
  });

  it('an answer of this sitting stays out even if an older list still shows it open', () => {
    const state = mergeQuestions(lockIn(createDeck([DATA, WEB])), [DATA, WEB]);
    expect(keys(state)).toEqual(['web-app']);
  });
});

describe('Park it', () => {
  it('puts the card at the very back, behind cards parked before, and shows the next', () => {
    const state = park(createDeck([DATA, WEB, { ...NEVER, parkedAt: '2026-12-15T09:00:00.000Z' }]));
    expect(keys(state)).toEqual(['web-app', 'never', 'data-storage']);
    expect(shownKey(state)).toBe('web-app');
    const screen = deckScreen(state);
    expect(screen.kind === 'card' && [screen.position, screen.total]).toEqual([1, 3]);
  });

  it('keeps the order the owner parked in, and the parked card comes round again with its note', () => {
    let state = setNote(createDeck([DATA, WEB, NEVER]), 'ask my partner');
    state = park(state);
    state = park(state);
    expect(keys(state)).toEqual(['never', 'data-storage', 'web-app']);
    state = lockIn(setWords(state, 'never sell it'));
    expect(shownKey(state)).toBe('data-storage');
    expect(draftFor(state, DATA).note).toBe('ask my partner');
  });

  it('agrees with the page once the park is recorded, and a reworded card leaves the back', () => {
    const parked = park(createDeck([DATA, WEB, NEVER]));
    const recorded = mergeQuestions(parked, [{ ...DATA, parkedAt: '2026-12-15T12:00:00.000Z' }, WEB, NEVER]);
    expect(keys(recorded)).toEqual(['web-app', 'never', 'data-storage']);
    const reworded = mergeQuestions(recorded, [{ ...DATA, cardRevision: 2, parkedAt: null }, WEB, NEVER]);
    expect(keys(reworded)).toEqual(['data-storage', 'web-app', 'never']);
    expect(reworded.parkedHere).toEqual([]);
  });

  it('the only card left comes straight back', () => {
    expect(shownKey(park(createDeck([DATA])))).toBe('data-storage');
  });
});

describe('Change', () => {
  function cleared(): PlanDeckState {
    let state = setNote(createDeck([DATA, WEB]), 'cheap please');
    state = lockIn(chooseNumber(state, 2));
    return lockIn(setWords(chooseNumber(state, 2), 'a phone app'));
  }

  it('reopens an answer at the card\'s current wording, filled in as answered', () => {
    const rewordedElsewhere = { ...DATA, cardRevision: 3, status: 'answered' as const, answer: { kind: 'option' as const, optionId: 'local' }, answeredBy: 'owner' as const };
    const state = startChange(mergeQuestions(cleared(), [rewordedElsewhere, WEB]), 'data-storage');
    const screen = deckScreen(state);
    expect(screen.kind === 'card' && [screen.mode, screen.question.cardRevision]).toEqual(['change', 3]);
    expect(pendingAnswer(state)).toEqual({ ok: true, answer: { kind: 'option', optionId: 'local' }, note: 'cheap please' });
  });

  it('answering again replaces the answer in the list and goes back to the end', () => {
    const state = startChange(cleared(), 'web-app');
    expect(pendingAnswer(state)).toEqual({ ok: true, answer: { kind: 'change', text: 'a phone app' }, note: null });
    const changed = lockIn(chooseNumber(state, 1));
    const screen = deckScreen(changed);
    expect(screen.kind).toBe('end');
    expect(changed.answeredHere.map((entry) => [entry.key, entry.answer])).toEqual([
      ['data-storage', { kind: 'option', optionId: 'local' }],
      ['web-app', { kind: 'keep' }],
    ]);
  });

  it('keeps a change begun on the end screen when the deck opens again through Change my answer', () => {
    const changing = chooseNumber(startChange(cleared(), 'data-storage'), 1);
    expect(changing.drafts['data-storage']).toMatchObject({ choice: 'shared' });
    const onRecord = { ...DATA, status: 'answered' as const, answer: { kind: 'option' as const, optionId: 'local' }, answeredBy: 'owner' as const, answeredAt: '2026-12-16T10:00:00.000Z', note: 'cheap please' };
    expect(createDeck([onRecord, WEB], changing.drafts, {}, 'data-storage').drafts['data-storage']).toMatchObject({ choice: 'shared', note: 'cheap please' });
  });

  it('"Keep my answer" goes back without changing anything', () => {
    const before = cleared();
    const back = cancelChange(setNote(startChange(before, 'web-app'), 'changed my mind'));
    expect(deckScreen(back).kind).toBe('end');
    expect(back.answeredHere).toEqual(before.answeredHere);
    expect(back.drafts['web-app']).toBeUndefined();
  });

  it('"Keep my answer" brings up a card Margo asked while the answer was reopened, not "Deck cleared"', () => {
    const changing = startChange(cleared(), 'web-app');
    // Margo asks another card while the owner is changing an answer.
    const asked = mergeQuestions(changing, [DATA, WEB, NEVER]);
    expect(deckScreen(asked).kind).toBe('card');
    const back = cancelChange(asked);
    expect(shownKey(back)).toBe('never');
    expect(deckScreen(back)).toMatchObject({ kind: 'card', mode: 'ask', position: 3, total: 3 });
  });
});

describe('a sitting after an earlier one', () => {
  it('starts with what the owner typed and did not send, choice, words and note', () => {
    const typed = setNote(setWords(chooseNumber(createDeck([WEB]), 2), 'a phone app'), 'ask me first');
    const again = createDeck([DATA, WEB], typed.drafts);
    expect(shownKey(again)).toBe('data-storage');
    expect(draftFor(again, WEB)).toEqual({ kind: 'keep', cardRevision: 1, choice: 'change', words: 'a phone app', note: 'ask me first', changing: null });
    expect(pendingAnswer(park(again))).toEqual({ ok: true, answer: { kind: 'change', text: 'a phone app' }, note: 'ask me first' });
  });

  it('a card Margo reworded since keeps only the note, shows her pick again and says it changed', () => {
    const typed = setNote(chooseNumber(createDeck([DATA]), 2), 'only if it stays on our phones');
    const reworded = { ...DATA, cardRevision: 2, card: { ...OPTIONS_CARD, question: 'Who may see the pantry?' } };
    const again = createDeck([reworded], typed.drafts, typed.notices);
    expect(shown(again)).toBe(reworded);
    // It says the owner's pick went: her pick, selected now, is not theirs.
    expect(again.notices['data-storage']).toMatchObject({ tone: 'info', text: "Margo changed this card, so your earlier pick was set back to Margo's. Read it again before you answer.", cardRevision: 2 });
    expect(pendingAnswer(again)).toEqual({ ok: true, answer: { kind: 'option', optionId: 'shared' }, note: 'only if it stays on our phones' });
    // A note alone: nothing was set back, and the line does not say so.
    const noted = setNote(createDeck([DATA]), 'only if it stays on our phones');
    expect(createDeck([reworded], noted.drafts).notices['data-storage']?.text).toBe('Margo changed this card. Read it again before you answer.');
    // An open card's words go.
    const written = setWords(createDeck([NEVER]), 'tins and jars');
    const rewritten = { ...NEVER, cardRevision: 2 };
    expect(createDeck([rewritten], written.drafts).notices['never']?.text).toBe('Margo changed this card, so what you wrote was cleared. Read it again before you answer.');
    // An unchanged card in the same sitting keeps its choice and says nothing.
    const kept = setWords(chooseNumber(createDeck([WEB]), 2), 'a phone app');
    const same = createDeck([reworded, WEB], { ...typed.drafts, ...kept.drafts });
    expect(same.notices['web-app']).toBeUndefined();
    expect(pendingAnswer(park(same))).toEqual({ ok: true, answer: { kind: 'change', text: 'a phone app' }, note: null });
  });

  it('a card taken back and asked again under the same key counts as newer', () => {
    const typed = setWords(chooseNumber(createDeck([WEB]), 2), 'a phone app');
    // Taken back while the deck was closed: nothing to answer, the draft waits.
    const withdrawn = createDeck([{ ...WEB, status: 'withdrawn' }], typed.drafts);
    expect(deckScreen(withdrawn).kind).toBe('end');
    // Asked again: the routes count one wording on and put it at the back.
    const reasked = { ...WEB, seq: 7, cardRevision: 2, card: { ...KEEP_CARD, question: 'Keep it as a phone app?' } };
    const again = createDeck([reasked], withdrawn.drafts, withdrawn.notices);
    expect(again.notices['web-app']?.text).toBe("Margo changed this card, so your earlier pick was set back to Margo's. Read it again before you answer.");
    expect(pendingAnswer(again)).toEqual({ ok: true, answer: { kind: 'keep' }, note: null });
  });

  it('an answer refused for a reworded card after the deck closed says it was not saved', () => {
    const sending = beginAction(setNote(chooseNumber(createDeck([DATA]), 2), 'cheap please'), 'data-storage', 'answer');
    // The deck closed with the answer out; the refusal settles its state unseen.
    const refused = actionRefused(sending, DATA, 'answer', Object.assign(new Error('moved on'), { code: 'question_changed' }));
    const reworded = { ...DATA, cardRevision: 2, card: { ...OPTIONS_CARD, question: 'Who may see the pantry?' } };
    const again = createDeck([reworded], refused.drafts, { ...refused.notices, other: { tone: 'problem', text: 'Choose one of the options first.', code: null, cardRevision: 1 } });
    expect(again.notices['data-storage']).toMatchObject({
      tone: 'refused',
      text: "Margo reworded this card while you were on it, so your answer was not saved and your earlier pick was set back to Margo's. This is the new wording: answer it again.",
      cardRevision: 2,
    });
    expect(pendingAnswer(again)).toEqual({ ok: true, answer: { kind: 'option', optionId: 'shared' }, note: 'cheap please' });
    // A line about an incomplete answer stays with its own sitting.
    expect(again.notices['other']).toBeUndefined();
  });
});

describe('the page\'s cards merge in without moving the owner', () => {
  it('a new card joins the deck in asking order; the card on screen stays', () => {
    const state = mergeQuestions(setNote(createDeck([WEB, NEVER]), 'half typed'), [WEB, NEVER, DATA]);
    expect(shownKey(state)).toBe('web-app');
    expect(keys(state)).toEqual(['data-storage', 'web-app', 'never']);
    expect(draftFor(state, WEB).note).toBe('half typed');
  });

  it('a reworded card on screen keeps its note and says it changed', () => {
    const reworded = { ...DATA, cardRevision: 2, card: { ...OPTIONS_CARD, question: 'Where should the list live?' } };
    const state = mergeQuestions(setNote(createDeck([DATA]), 'cheap please'), [reworded]);
    expect(shown(state).card.question).toBe('Where should the list live?');
    expect(draftFor(state, reworded).note).toBe('cheap please');
    expect(state.notices['data-storage']).toMatchObject({ tone: 'info', text: 'Margo changed this card. Read it again before you answer.' });
  });

  it('a card taken back while on screen stays, says so, and Next moves on', () => {
    const state = mergeQuestions(setNote(createDeck([DATA, WEB]), 'keep these words'), [{ ...DATA, status: 'withdrawn' }, WEB]);
    const screen = deckScreen(state);
    expect(screen.kind === 'card' && [screen.question.key, screen.gone]).toEqual(['data-storage', { kind: 'withdrawn' }]);
    expect(draftFor(state, DATA).note).toBe('keep these words');
    expect(shownKey(skipGone(state))).toBe('web-app');
  });

  it('a card Margo settled from the conversation says what she recorded', () => {
    const settled = { ...DATA, status: 'answered' as const, answer: { kind: 'option' as const, optionId: 'local' }, note: 'on each phone', answeredBy: 'planner' as const };
    const screen = deckScreen(mergeQuestions(createDeck([DATA]), [settled]));
    expect(screen.kind === 'card' && screen.gone).toEqual({ kind: 'answered', by: 'planner', says: 'On each phone' });
  });

  it('a card on screen the page no longer lists is kept as taken back', () => {
    const state = mergeQuestions(createDeck([DATA, WEB]), [WEB]);
    const screen = deckScreen(state);
    expect(screen.kind === 'card' && [screen.question.key, screen.gone]).toEqual(['data-storage', { kind: 'withdrawn' }]);
  });

  it('the owner\'s own answer arriving while it is sent is not "answered elsewhere"', () => {
    const sending = beginAction(createDeck([DATA, WEB]), 'data-storage', 'answer');
    const echoed = mergeQuestions(sending, [{ ...DATA, status: 'answered', answer: { kind: 'option', optionId: 'shared' }, answeredBy: 'owner' }, WEB]);
    const screen = deckScreen(echoed);
    expect(screen.kind === 'card' && screen.gone).toBeNull();
  });

  it('on the end screen a new card comes up', () => {
    const state = mergeQuestions(lockIn(createDeck([DATA])), [{ ...DATA, status: 'answered' }, WEB]);
    expect(shownKey(state)).toBe('web-app');
  });

  it('a card off screen that Margo rewords drops the choice made for the old wording and says it changed', () => {
    // The owner chooses on the first card, parks it, and is on the next one.
    const parked = park(chooseNumber(setNote(createDeck([DATA, WEB]), 'cheap please'), 2));
    expect(shownKey(parked)).toBe('web-app');
    const reworded = { ...DATA, cardRevision: 2, card: { ...OPTIONS_CARD, question: 'Who may see the pantry?' } };
    const merged = mergeQuestions(parked, [reworded, WEB]);
    expect(shownKey(merged)).toBe('web-app');
    expect(merged.notices['web-app']).toBeUndefined();
    const back = lockIn(merged);
    expect(shown(back)).toBe(reworded);
    expect(back.notices['data-storage']?.text).toBe("Margo changed this card, so your earlier pick was set back to Margo's. Read it again before you answer.");
    expect(pendingAnswer(back)).toEqual({ ok: true, answer: { kind: 'option', optionId: 'shared' }, note: 'cheap please' });
  });

  it('a question that settles after its card was reworded keeps the choice the owner kept on the new wording', () => {
    const asking = beginAction(setNote(chooseNumber(createDeck([DATA, WEB]), 2), 'is a server dear?'), 'data-storage', 'ask');
    const reworded = { ...DATA, cardRevision: 2, card: { ...OPTIONS_CARD, question: 'Where should the list live?' } };
    const asked = askSent(mergeQuestions(asking, [reworded, WEB]), DATA, 'is a server dear?');
    const later = mergeQuestions(park(asked), [{ ...reworded, parkedAt: '2026-12-15T12:00:00.000Z' }, WEB]);
    expect(selectedChoice(reworded, draftFor(later, reworded))).toBe('local');
  });

  it('a question or a refusal that settles after its card was reworded still says the card changed, at the next read too', () => {
    const asking = beginAction(setNote(chooseNumber(createDeck([DATA, WEB]), 2), 'is a server dear?'), 'data-storage', 'ask');
    const reworded = { ...DATA, cardRevision: 2, card: { ...OPTIONS_CARD, question: 'Where should the list live?' } };
    const changed = mergeQuestions(asking, [reworded, WEB]);
    expect(changed.notices['data-storage']?.text).toBe('Margo changed this card. Read it again before you answer.');
    // The owner's choice for the old wording stays: so does the line.
    const asked = mergeQuestions(askSent(changed, DATA, 'is a server dear?'), [reworded, WEB]);
    expect(asked.notices['data-storage']).toMatchObject({
      tone: 'info',
      text: 'You asked Margo: “is a server dear?” She answers in the conversation; this card stays open. Margo changed this card meanwhile. Read it again before you answer.',
      cardRevision: 2,
    });
    expect(selectedChoice(reworded, draftFor(asked, reworded))).toBe('local');
    const refused = mergeQuestions(actionRefused(changed, DATA, 'ask', Object.assign(new Error('offline'), { code: 'plan_unreachable' })), [reworded, WEB]);
    expect(refused.notices['data-storage']).toMatchObject({
      tone: 'refused',
      text: 'That did not reach Gru Command, so your question did not reach Margo. Check the connection and try again. Margo changed this card meanwhile. Read it again before you answer.',
      cardRevision: 2,
    });
    expect(selectedChoice(reworded, draftFor(refused, reworded))).toBe('local');
    // Settled before any reword, the line is only its own.
    const plain = askSent(asking, DATA, 'is a server dear?');
    expect(plain.notices['data-storage']).toMatchObject({ text: 'You asked Margo: “is a server dear?” She answers in the conversation; this card stays open.', cardRevision: 1 });
  });

  it('the card on screen keeps the choice made for it when reworded, and it holds when the card moves off screen', () => {
    const chosen = chooseNumber(createDeck([DATA, WEB]), 2);
    const reworded = { ...DATA, cardRevision: 2, card: { ...OPTIONS_CARD, question: 'Where should the list live?' } };
    const merged = mergeQuestions(chosen, [reworded, WEB]);
    expect(merged.notices['data-storage']?.text).toBe('Margo changed this card. Read it again before you answer.');
    expect(selectedChoice(reworded, draftFor(merged, reworded))).toBe('local');
    // Read on screen: parking it and a later read keep the choice.
    const later = mergeQuestions(park(merged), [{ ...reworded, parkedAt: '2026-12-15T12:00:00.000Z' }, WEB]);
    expect(selectedChoice(reworded, draftFor(later, reworded))).toBe('local');
  });

  it('a card unparked by rewording does not take the screen from the card the owner is on', () => {
    const state = createDeck([WEB, { ...DATA, parkedAt: '2026-12-15T09:00:00.000Z' }]);
    expect(shownKey(state)).toBe('web-app');
    const merged = mergeQuestions(state, [WEB, { ...DATA, cardRevision: 2, parkedAt: null }]);
    expect(shownKey(merged)).toBe('web-app');
    expect(keys(merged)).toEqual(['data-storage', 'web-app']);
  });
});

describe('a refused handler leaves the card in place with a line', () => {
  it('question_changed: the card stays; once the new wording arrives the line says so', () => {
    const sending = beginAction(createDeck([DATA, WEB]), 'data-storage', 'answer');
    const refused = actionRefused(sending, DATA, 'answer', Object.assign(new Error('moved on'), { code: 'question_changed' }));
    expect(refused.busy).toBeNull();
    expect(shownKey(refused)).toBe('data-storage');
    expect(refused.notices['data-storage']?.text).toBe('Margo reworded this card while you were on it, so your answer was not saved. The new wording shows here as soon as it arrives.');
    const reworded = { ...DATA, cardRevision: 2, card: { ...OPTIONS_CARD, question: 'Where should the list live?' } };
    const merged = mergeQuestions(refused, [reworded, WEB]);
    expect(shown(merged)).toBe(reworded);
    expect(merged.notices['data-storage']?.text).toBe('Margo reworded this card while you were on it, so your answer was not saved. This is the new wording: answer it again.');
  });

  it('question_changed after the new wording already arrived says so at once', () => {
    const reworded = { ...DATA, cardRevision: 2 };
    const sending = mergeQuestions(beginAction(createDeck([DATA]), 'data-storage', 'answer'), [reworded]);
    const refused = actionRefused(sending, DATA, 'answer', Object.assign(new Error('x'), { code: 'question_changed' }));
    expect(refused.notices['data-storage']).toMatchObject({ cardRevision: 2, text: expect.stringContaining('This is the new wording') });
  });

  it('says in plain words what each refusal means', () => {
    const coded = (code: string): Error => Object.assign(new Error('detail from the route'), { code });
    expect(refusalLine('answer', coded('question_withdrawn'))).toBe('Margo took this card back, so your answer was not saved. There is nothing to answer here now.');
    expect(refusalLine('park', coded('question_answered'))).toBe('This card already has an answer, so the card was not parked. Change it from the end of the deck.');
    expect(refusalLine('answer', coded('plan_archived'))).toBe('This plan is archived and takes no more changes, so your answer was not saved.');
    expect(refusalLine('ask', new TypeError('Failed to fetch'))).toBe('That did not reach Gru Command, so your question did not reach Margo. Check the connection and try again.');
    expect(refusalLine('answer', coded('network'))).toBe('That did not reach Gru Command, so your answer was not saved. Check the connection and try again.');
    // The page's client names a request that got no answer plan_unreachable.
    expect(refusalLine('park', coded('plan_unreachable'))).toBe('That did not reach Gru Command, so the card was not parked. Check the connection and try again.');
    expect(refusalLine('answer', coded('plan_invalid'))).toBe('Gru Command did not take that, so your answer was not saved (detail from the route).');
  });

  it('keeps the owner\'s words where they were', () => {
    const typed = setNote(chooseNumber(createDeck([DATA]), 2), 'cheap please');
    const refused = actionRefused(beginAction(typed, 'data-storage', 'answer'), DATA, 'answer', new Error('offline'));
    expect(pendingAnswer(refused)).toEqual({ ok: true, answer: { kind: 'option', optionId: 'local' }, note: 'cheap please' });
    expect(refused.answeredHere).toEqual([]);
  });
});

describe('the deck refuses a card list it cannot show', () => {
  it('a key twice, cards of two plans, or a second send while one runs', () => {
    expect(() => createDeck([DATA, DATA])).toThrow(PlanDeckError);
    expect(() => createDeck([DATA, { ...WEB, planId: 'plan-ffffffffffff' }])).toThrow('a deck shows one plan');
    expect(() => mergeQuestions(createDeck([DATA]), [WEB, WEB])).toThrow('card "web-app" twice');
    expect(() => beginAction(beginAction(createDeck([DATA]), 'data-storage', 'answer'), 'data-storage', 'park')).toThrow(PlanDeckError);
  });
});

describe('a conflict card (#693 phase 6)', () => {
  const CONFLICT: PlanCardJson = {
    kind: 'conflict',
    question: 'The plan and the work disagree about R3',
    context: "Quick add's minion found that the plan can't be built as it says here.",
    tag: null,
    options: [{ id: 'leave', label: 'Leave the plan as it is', consequence: "If it can't be built as written, Quick add stops and is not merged. Otherwise its minion builds the plan as it says." }],
    recommendedOption: null,
    recommendation: 'Scanning cannot be built with this library.',
    keep: null,
    conflict: {
      part: 'requirement-R3', label: 'R3', revision: 1,
      planSays: 'R3: Adding something takes one scan or a few typed letters.',
      ifNothing: 'Quick add stays stopped at this point.',
      turnedOut: 'The barcode library reads QR codes only.', buildable: true,
    },
  };
  const CARD = question('conflict-requirement-r3-abc', 3, CONFLICT);

  it('offers its options and the owner\'s own change, and answers either', () => {
    // "Change the plan" comes before "Leave the plan as it is": Leave stays last.
    expect(choicesOf(CONFLICT)).toEqual(['change', 'leave']);
    expect(choicesOf({ ...CONFLICT, options: [{ id: 'scan-later', label: 'Scan later', consequence: 'Typing now.' }, ...CONFLICT.options] })).toEqual(['scan-later', 'change', 'leave']);
    const deck = createDeck([CARD]);
    expect(selectedChoice(CARD, draftFor(deck, CARD))).toBe('leave');
    expect(pendingAnswer(deck)).toEqual({ ok: true, answer: { kind: 'option', optionId: 'leave' }, note: null });
    const changed = choose(setWords(deck, 'Type it instead.'), 'change');
    expect(pendingAnswer(changed)).toEqual({ ok: true, answer: { kind: 'change', text: 'Type it instead.' }, note: null });
    expect(describeAnswer(CONFLICT, { kind: 'option', optionId: 'leave' })).toBe('Leave the plan as it is');
    expect(stampFor(CONFLICT, { kind: 'option', optionId: 'leave' })).toEqual({ text: 'Locked in', tone: 'done', fly: 'right' });
    // A fallback conflict card has no pick to leave to Margo: M does nothing.
    expect(deckKeyCommand(deck, 'm')).toBeNull();
    expect(deckKeyCommand(createDeck([question('conflict-requirement-r3-pick', 4, { ...CONFLICT, recommendedOption: 'leave' })]), 'm')).toEqual({ kind: 'your-call' });
  });
});

describe('stamps and words', () => {
  it('each answer gets its stamp and the way it flies', () => {
    expect(stampFor(OPTIONS_CARD, { kind: 'option', optionId: 'shared' })).toEqual({ text: 'Agreed', tone: 'done', fly: 'right' });
    expect(stampFor(OPTIONS_CARD, { kind: 'option', optionId: 'local' })).toEqual({ text: 'Locked in', tone: 'done', fly: 'right' });
    expect(stampFor(KEEP_CARD, { kind: 'keep' })).toEqual({ text: 'Kept', tone: 'done', fly: 'right' });
    expect(stampFor(KEEP_CARD, { kind: 'change', text: 'x' })).toEqual({ text: 'Changed', tone: 'change', fly: 'left' });
    expect(stampFor(OPEN_CARD, { kind: 'text', text: 'x' })).toEqual({ text: 'Noted', tone: 'done', fly: 'right' });
    expect(stampFor(OPEN_CARD, { kind: 'your-call' })).toEqual({ text: "Margo's call", tone: 'call', fly: 'left' });
    expect(stampFor(OPEN_CARD, 'park')).toEqual({ text: 'Parked', tone: 'park', fly: 'down' });
  });

  it('"Your call, Margo" names what stands', () => {
    expect(describeAnswer(OPTIONS_CARD, { kind: 'your-call' })).toBe("A shared account · Margo's call");
    expect(describeAnswer(KEEP_CARD, { kind: 'your-call' })).toBe("A web app · Margo's call");
    expect(describeAnswer(OPEN_CARD, { kind: 'your-call' })).toBe("Margo's call");
    expect(describeAnswer(KEEP_CARD, { kind: 'change', text: 'a phone app' })).toBe('Change to: a phone app');
  });
});

describe('moving between the questions (#820)', () => {
  const FOURTH = question('fourth', 4, OPTIONS_CARD);
  const FOUR = [DATA, WEB, NEVER, FOURTH] as const;
  const BOARD = question('layout', 5, { ...OPTIONS_CARD, board: { releases: [] } });
  const answeredAs = (card: PlanQuestionJson, optionId = 'local'): PlanQuestionJson =>
    ({ ...card, status: 'answered', answer: { kind: 'option', optionId }, answeredBy: 'owner', parkedAt: null });
  const places = (state: PlanDeckState): readonly string[] => deckPlaces(state).map((place) => `${place.key}:${place.status}`);
  const at = (state: PlanDeckState): readonly [number, number] => {
    const screen = deckScreen(state);
    if (screen.kind !== 'card') throw new Error('expected a card on screen');
    // The count is the shown card's place in the list the dots are drawn from.
    expect(deckPlaces(state)[screen.position - 1]?.key).toBe(screen.question.key);
    expect(deckPlaces(state).length).toBe(screen.total);
    return [screen.position, screen.total];
  };

  it('a jump changes only the card shown: order, drafts, parks and answers stay', () => {
    const typed = setNote(chooseNumber(createDeck(FOUR), 2), 'half a tho');
    const jumped = jumpTo(typed, 'never');
    expect(jumped).toEqual({ ...typed, current: 'never' });
    expect(at(jumped)).toEqual([3, 4]);
    const written = setWords(jumped, 'never sell');
    const back = jumpTo(written, 'data-storage');
    expect(draftFor(back, DATA)).toMatchObject({ choice: 'local', note: 'half a tho' });
    expect(draftFor(jumpTo(back, 'never'), NEVER).words).toBe('never sell');
  });

  it('does nothing while a card is being sent, for the card already shown, or for a key with no place', () => {
    const state = createDeck(FOUR);
    const busy = beginAction(state, 'data-storage', 'answer');
    expect(jumpTo(busy, 'never')).toBe(busy);
    expect(jumpTo(state, 'data-storage')).toBe(state);
    expect(jumpTo(state, 'nothing')).toBe(state);
  });

  it('counts the shown card by its place, opened at a card that is not first too', () => {
    expect(at(createDeck(FOUR, {}, {}, 'never'))).toEqual([3, 4]);
    expect(at(createDeck(FOUR))).toEqual([1, 4]);
  });

  it('goes on to the next question that waits after the one answered, then wraps round to the skipped ones', () => {
    let state = lockIn(jumpTo(createDeck(FOUR), 'web-app'));
    expect([shownKey(state), at(state)]).toEqual(['never', [3, 4]]);
    state = lockIn(jumpTo(state, 'fourth'));
    expect([shownKey(state), at(state)]).toEqual(['data-storage', [1, 4]]);
    state = lockIn(state);
    expect(shownKey(state)).toBe('never');
    expect(places(state)).toEqual(['data-storage:answered', 'web-app:answered', 'never:waiting', 'fourth:answered']);
  });

  it('a park goes to the back and the next one after it is up', () => {
    const state = park(jumpTo(createDeck(FOUR), 'web-app'));
    expect(places(state)).toEqual(['data-storage:waiting', 'never:waiting', 'fourth:waiting', 'web-app:parked']);
    expect([shownKey(state), at(state)]).toEqual(['never', [2, 4]]);
  });

  it('a parked card keeps its place at the back once answered, parked in this sitting or before it', () => {
    const before = { ...DATA, parkedAt: '2026-12-15T09:00:00.000Z' };
    let state = park(createDeck([before, WEB, NEVER]));
    expect(places(state)).toEqual(['never:waiting', 'data-storage:parked', 'web-app:parked']);
    state = lockIn(jumpTo(state, 'web-app'));
    state = lockIn(jumpTo(state, 'data-storage'));
    state = mergeQuestions(state, [answeredAs(before), answeredAs(WEB), NEVER]);
    expect(places(state)).toEqual(['never:waiting', 'data-storage:answered', 'web-app:answered']);
    expect(at(state)).toEqual([1, 3]);
  });

  it('new questions, withdrawn ones and ones answered elsewhere keep the count and the list together', () => {
    let state = jumpTo(createDeck([DATA, NEVER, FOURTH]), 'never');
    state = mergeQuestions(state, [DATA, WEB, NEVER, FOURTH]);
    expect(at(state)).toEqual([3, 4]);
    state = mergeQuestions(state, [{ ...DATA, status: 'withdrawn' }, WEB, NEVER, FOURTH]);
    expect(at(state)).toEqual([2, 3]);
    state = mergeQuestions(state, [{ ...DATA, status: 'withdrawn' }, WEB, NEVER, answeredAs(FOURTH)]);
    expect(places(state)).toEqual(['web-app:waiting', 'never:waiting', 'fourth:answered']);
    // Taken back while shown: it keeps its place until the owner moves on.
    state = mergeQuestions(state, [{ ...DATA, status: 'withdrawn' }, WEB, { ...NEVER, status: 'withdrawn' }, answeredAs(FOURTH)]);
    expect([places(state), at(state)]).toEqual([['web-app:waiting', 'never:gone', 'fourth:answered'], [2, 3]]);
    expect(places(jumpTo(state, 'web-app'))).toEqual(['web-app:waiting', 'fourth:answered']);
  });

  it('opens an answer as Change does, keeps a change half made, and comes back to the card left', () => {
    const answered = lockIn(createDeck(FOUR));
    const changing = chooseNumber(jumpTo(setNote(answered, 'web note'), 'data-storage'), 2);
    expect(deckScreen(changing)).toMatchObject({ kind: 'card', mode: 'change', position: 1, total: 4 });
    const away = jumpTo(changing, 'never');
    expect([away.editing, shownKey(away)]).toEqual([null, 'never']);
    const again = jumpTo(away, 'data-storage');
    expect(draftFor(again, DATA).choice).toBe('local');
    const saved = lockIn(again);
    expect(shownKey(saved)).toBe('never');
    expect(draftFor(saved, WEB).note).toBe('web note');
    expect(saved.answeredHere.map((entry) => entry.answer)).toEqual([{ kind: 'option', optionId: 'local' }]);
  });

  it('keeps the answered card the deck was opened at in the list after a jump away', () => {
    const state = createDeck([answeredAs(DATA), WEB, NEVER], {}, {}, 'data-storage');
    expect(at(state)).toEqual([1, 3]);
    const away = jumpTo(chooseNumber(state, 3), 'never');
    expect(places(away)).toEqual(['data-storage:answered', 'web-app:waiting', 'never:waiting']);
    expect(draftFor(jumpTo(away, 'data-storage'), DATA).choice).toBe('paper');
  });

  it('a board approved while the deck is up opens again to read only, and moving on leaves it behind', () => {
    const approved = mergeQuestions(createDeck([DATA, BOARD], {}, {}, 'layout'), [DATA, answeredAs(BOARD)]);
    expect(deckScreen(approved)).toMatchObject({ mode: 'ask', gone: { kind: 'answered' } });
    const next = skipGone(approved);
    expect(shownKey(next)).toBe('data-storage');
    const reading = jumpTo(next, 'layout');
    expect(deckScreen(reading)).toMatchObject({ kind: 'card', mode: 'read', gone: null, position: 2, total: 2 });
    expect(shownKey(cancelChange(reading))).toBe('data-storage');
    // Straight from the approved board to another answer: it is not come back to.
    const other = mergeQuestions(createDeck([DATA, WEB, BOARD], {}, {}, 'layout'), [answeredAs(DATA), WEB, answeredAs(BOARD)]);
    expect(shownKey(cancelChange(jumpTo(other, 'data-storage')))).toBe('web-app');
  });

  it('a park from the middle goes on to the next one, also when the page reads the plan again before the park settles', () => {
    const sent = beginAction(jumpTo(createDeck(FOUR), 'web-app'), 'web-app', 'park');
    const read = mergeQuestions(sent, [DATA, { ...WEB, parkedAt: '2026-12-15T12:00:00.000Z' }, NEVER, FOURTH]);
    const state = parkSaved(read, WEB);
    expect([shownKey(state), places(state)]).toEqual(['never', ['data-storage:waiting', 'never:waiting', 'fourth:waiting', 'web-app:parked']]);
  });

  it('Next card on a card answered elsewhere goes on from its place, not back to the first', () => {
    const shownThird = jumpTo(createDeck(FOUR), 'web-app');
    const state = skipGone(mergeQuestions(shownThird, [DATA, answeredAs(WEB), NEVER, FOURTH]));
    expect(shownKey(state)).toBe('never');
  });

  describe('an answer recorded over what the owner had not sent', () => {
    const recorded = (card: PlanQuestionJson, answer: PlanQuestionJson['answer'], note: string | null = null): PlanQuestionJson =>
      ({ ...card, status: 'answered', answer, note, answeredBy: 'planner' });

    it('keeps the words and the note, and says what was recorded', () => {
      const typed = jumpTo(setNote(setWords(createDeck([NEVER, FOURTH]), 'my long answer'), 'my question'), 'fourth');
      const hers = recorded(NEVER, { kind: 'text', text: 'hers' });
      const state = jumpTo(mergeQuestions(typed, [hers, FOURTH]), 'never');
      expect(draftFor(state, hers)).toMatchObject({ words: 'my long answer', note: 'my question' });
      const line = 'Margo recorded your answer from the conversation: hers. Your own answer is still here: lock it in to change that one. Your question is still in the box: Ask Margo sends it.';
      expect(state.notices['never']).toMatchObject({ tone: 'info', text: line });
      // There on coming back, with its line; and in a deck opened at the card.
      const again = jumpTo(jumpTo(state, 'fourth'), 'never');
      expect([draftFor(again, hers).words, again.notices['never']?.text]).toEqual(['my long answer', line]);
      const opened = createDeck([hers, FOURTH], typed.drafts, {}, 'never');
      expect([draftFor(opened, hers).words, opened.notices['never']?.text]).toEqual(['my long answer', line]);
      // Next card while it was on screen keeps them too.
      const onScreen = setWords(createDeck([NEVER, FOURTH]), 'my long answer');
      const back = jumpTo(skipGone(mergeQuestions(onScreen, [hers, FOURTH])), 'never');
      expect(draftFor(back, hers).words).toBe('my long answer');
    });

    it('keeps a "change it" with its words, a note beside the recorded one, and says when a pick was replaced', () => {
      const change = jumpTo(setWords(chooseNumber(createDeck([WEB, FOURTH]), 2), 'a phone app'), 'fourth');
      const kept = recorded(WEB, { kind: 'keep' });
      expect(pendingAnswer(jumpTo(mergeQuestions(change, [kept, FOURTH]), 'web-app'))).toEqual({ ok: true, answer: { kind: 'change', text: 'a phone app' }, note: null });
      const picked = jumpTo(setNote(chooseNumber(createDeck([DATA, WEB]), 3), 'mine'), 'web-app');
      const local = recorded(DATA, { kind: 'option', optionId: 'local' }, 'hers');
      const state = jumpTo(mergeQuestions(picked, [local, WEB]), 'data-storage');
      expect(draftFor(state, local)).toMatchObject({ choice: 'local', note: 'mine' });
      expect(state.notices['data-storage']?.text).toBe('Margo recorded your answer from the conversation: On each phone. Your note is still here: lock it in to send it with the answer chosen here. The note on that answer is: “hers” Your earlier pick was replaced by that answer.');
      const only = jumpTo(mergeQuestions(jumpTo(chooseNumber(createDeck([DATA, WEB]), 3), 'web-app'), [local, WEB]), 'data-storage');
      expect(draftFor(only, local)).toMatchObject({ choice: 'local', note: 'hers' });
      expect(only.notices['data-storage']?.text).toBe('Margo recorded your answer from the conversation: On each phone. Your earlier pick was replaced by that answer.');
    });

    it('says about what is kept only what Lock it in would do with it', () => {
      const said = (typed: PlanDeckState, answered: PlanQuestionJson): [string, ReturnType<typeof pendingAnswer>, PlanDeckState] => {
        const state = jumpTo(mergeQuestions(jumpTo(typed, 'fourth'), [answered, FOURTH]), answered.key);
        return [state.notices[answered.key]!.text.replace(/^Margo recorded your answer from the conversation: [^.]*\. /u, ''), pendingAnswer(state), state];
      };
      const hers = recorded(NEVER, { kind: 'text', text: 'hers' });
      const open = createDeck([NEVER, FOURTH]);
      const keep = chooseNumber(createDeck([WEB, FOURTH]), 2);
      const kept = recorded(WEB, { kind: 'keep' });
      // Open card: the words are the answer; the box only asks.
      expect(said(setWords(open, 'mine'), hers).slice(0, 2)).toEqual([
        'Your own answer is still here: lock it in to change that one.', { ok: true, answer: { kind: 'text', text: 'mine' }, note: null },
      ]);
      expect(said(setNote(open, 'What does this cost?'), hers).slice(0, 2)).toEqual([
        'Your question is still in the box: Ask Margo sends it.', { ok: true, answer: { kind: 'text', text: 'hers' }, note: null },
      ]);
      // Keep card: words under "Change it", chosen or not, and a note.
      expect(said(setWords(keep, 'a phone app'), kept).slice(0, 2)).toEqual([
        'Your own answer is still here: lock it in to change that one.', { ok: true, answer: { kind: 'change', text: 'a phone app' }, note: null },
      ]);
      const [line, pending, state] = said(chooseNumber(setWords(keep, 'a phone app'), 1), kept);
      expect([line, pending]).toEqual([
        'Your words “a phone app” wait under “Change it”: choose it to send them.', { ok: true, answer: { kind: 'keep' }, note: null },
      ]);
      expect(pendingAnswer(chooseNumber(state, 2))).toEqual({ ok: true, answer: { kind: 'change', text: 'a phone app' }, note: null });
      expect(said(setNote(createDeck([WEB, FOURTH]), 'mine'), kept).slice(0, 2)).toEqual([
        'Your note is still here: lock it in to send it with the answer chosen here.', { ok: true, answer: { kind: 'keep' }, note: 'mine' },
      ]);
      expect(said(setNote(setWords(keep, 'a phone app'), 'mine'), kept).slice(0, 2)).toEqual([
        'Your own answer is still here: lock it in to change that one. Your note goes with it.', { ok: true, answer: { kind: 'change', text: 'a phone app' }, note: 'mine' },
      ]);
    });

    it('a question in an open card\'s box outlives the answer: locked in, left to Margo or kept, it is there on coming back', () => {
      const typed = jumpTo(setNote(createDeck([NEVER, FOURTH]), 'What does this cost?'), 'fourth');
      const hers = recorded(NEVER, { kind: 'text', text: 'hers' });
      const opened = jumpTo(mergeQuestions(typed, [hers, FOURTH]), 'never');
      const text = { kind: 'text' as const, text: 'hers' };
      const after = [
        jumpTo(answerSaved(beginAction(opened, 'never', 'answer'), hers, text, null), 'never'),
        jumpTo(cancelChange(opened), 'never'),
        jumpTo(answerSaved(beginAction(setNote(createDeck([NEVER, FOURTH]), 'What does this cost?'), 'never', 'answer'), NEVER, { kind: 'your-call' }, null), 'never'),
      ];
      expect(after.map((state) => state.drafts['never']?.note)).toEqual(['What does this cost?', 'What does this cost?', 'What does this cost?']);
      expect(after.map((state) => state.drafts['never']?.words)).toEqual(['hers', 'hers', '']);
      // It is the owner's own answer, not one recorded over them: no line.
      expect(after.map((state) => state.notices['never'])).toEqual([undefined, undefined, undefined]);
      // Read again from the server, it is still taken up as it was left.
      const read = mergeQuestions(jumpTo(after[0]!, 'fourth'), [{ ...hers, answeredBy: 'owner' }, FOURTH]);
      expect(draftFor(jumpTo(read, 'never'), hers).note).toBe('What does this cost?');
      // Sent, it is gone; a note is part of its answer, and a recorded one is no question.
      expect(askSent(beginAction(opened, 'never', 'ask'), hers, 'What does this cost?').drafts['never']?.note).toBe('');
      const noted = setNote(createDeck([WEB, FOURTH]), 'mine');
      expect(answerSaved(beginAction(noted, 'web-app', 'answer'), WEB, { kind: 'keep' }, 'mine').drafts).toEqual({});
      expect(cancelChange(createDeck([recorded(NEVER, text, 'said in passing'), FOURTH], {}, {}, 'never')).drafts).toEqual({});
    });

    it('says when words are replaced, keeps what a rewording cleared said, and says nothing when nothing was put on the card', () => {
      // Words behind a choice since taken back, under a recorded change.
      const hidden = jumpTo(chooseNumber(setWords(chooseNumber(createDeck([WEB, FOURTH]), 2), 'a phone app'), 1), 'fourth');
      const hers = recorded(WEB, { kind: 'change', text: 'a desktop app' });
      const state = jumpTo(mergeQuestions(hidden, [hers, FOURTH]), 'web-app');
      expect(draftFor(state, hers)).toMatchObject({ choice: 'change', words: 'a desktop app' });
      expect(state.notices['web-app']?.text).toContain('Your words “a phone app” were replaced by that answer.');
      const written = jumpTo(setWords(createDeck([NEVER, FOURTH]), 'mine'), 'fourth');
      const reworded = mergeQuestions(written, [{ ...recorded(NEVER, { kind: 'text', text: 'hers' }), cardRevision: 2 }, FOURTH]);
      expect(jumpTo(reworded, 'never').notices['never']?.text).toContain('so what you wrote was cleared');
      const plain = jumpTo(mergeQuestions(jumpTo(createDeck([DATA, WEB]), 'web-app'), [recorded(DATA, { kind: 'option', optionId: 'local' }, 'hers'), WEB]), 'data-storage');
      expect([plain.drafts['data-storage']?.note, plain.notices['data-storage']]).toEqual(['hers', undefined]);
      // A change opened and left as it was follows the answer recorded since.
      const opened = jumpTo(createDeck([recorded(DATA, { kind: 'option', optionId: 'local' }, 'old'), WEB], {}, {}, 'data-storage'), 'web-app');
      const anew = jumpTo(mergeQuestions(opened, [recorded(DATA, { kind: 'option', optionId: 'paper' }, 'new'), WEB]), 'data-storage');
      expect([anew.drafts['data-storage']?.note, anew.notices['data-storage']]).toEqual(['new', undefined]);
    });
  });
});
