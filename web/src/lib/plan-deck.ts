/**
 * The question deck's state (Plan room, #693; docs/PLAN-ROOM.md, "The
 * question deck"): pure functions over the cards the page hands in, no DOM.
 *
 * The deck is the open cards in asking order with parked ones at the back.
 * One card is shown at a time and stays shown while the owner is on it,
 * whatever arrives meanwhile: a new card joins the deck, a reworded card
 * keeps the owner's note, and a card Margo takes back stays on screen with
 * a line saying so until the owner moves on. Margo's pick is pre-selected
 * (for a `keep` card, "keep"), so agreeing is one tap. What the owner
 * answers in this sitting is listed on the end screen, each with Change,
 * which reopens the card at its current wording.
 *
 * The owner can move to any question at any time (#820, `jumpTo`). One list
 * (`deckPlaces`) gives the dots, "Question N of M", Previous and Next and
 * the card that comes up after an answer, so they never disagree.
 *
 * The JSON types mirror src/ledger/plans.ts (`PlanQuestion` as the routes
 * send it); the web bundle does not import backend modules.
 */

/** The planner's working name, in every line the owner reads. */
export const PLANNER_NAME = 'Margo';

/** Bounds the routes enforce (src/ledger/plans.ts); the deck's fields stop
 * there so a typed answer is never refused for its length. */
export const PLAN_NOTE_MAX_CHARS = 1_000;
export const PLAN_ANSWER_TEXT_MAX_CHARS = 2_000;
export const PLAN_MESSAGE_MAX_CHARS = 20_000;

export type PlanCardKindJson = 'options' | 'keep' | 'open' | 'conflict';
export type PlanQuestionStatusJson = 'open' | 'answered' | 'withdrawn';
export type PlanAnswererJson = 'owner' | 'planner';

export interface PlanCardOptionJson {
  readonly id: string;
  readonly label: string;
  /** What choosing it means for the owner. */
  readonly consequence: string;
  /** What choosing it gives up (#745 decision boards). */
  readonly tradeoffs?: string;
  /** Margo's pictures of this option, pinned (`key@version`). */
  readonly pictures?: readonly string[];
}

/** A conflict card's facts (#693 phase 6): GC quotes the plan, Margo writes
 * what is so; the card's own options carry "Leave the plan as it is" last. */
export interface PlanConflictCardFactsJson {
  readonly part: string;
  readonly label: string;
  readonly revision: number;
  readonly planSays: string;
  readonly ifNothing: string;
  readonly turnedOut: string | null;
  readonly buildable: boolean | null;
  /** The first report's proof and whose it was, folded under the options. */
  readonly proof?: {
    readonly by: 'minion' | 'gru';
    readonly title: string;
    readonly text: string;
  };
}

export interface PlanCardJson {
  readonly kind: PlanCardKindJson;
  readonly question: string;
  readonly context: string;
  readonly tag: string | null;
  /** `options` and `conflict` cards; empty otherwise. */
  readonly options: readonly PlanCardOptionJson[];
  /** `options` and `conflict` cards: the planner's pick, one of `options`. */
  readonly recommendedOption: string | null;
  /** Why the planner picks or assumed it. */
  readonly recommendation: string | null;
  /** `keep` cards only: the thing the planner assumed. */
  readonly keep: string | null;
  /** `conflict` cards only: the facts GC took from the plan and the report. */
  readonly conflict?: PlanConflictCardFactsJson;
  /** `options` cards only: a decision board (#745), naming the build heists
   * its choice releases; absent on an ordinary options card. */
  readonly board?: { readonly releases: readonly string[] };
  /** Margo's pictures for the whole card, pinned (`key@version`). */
  readonly pictures?: readonly string[];
}

export type PlanAnswerJson =
  | { readonly kind: 'option'; readonly optionId: string }
  | { readonly kind: 'your-call' }
  | { readonly kind: 'keep' }
  | { readonly kind: 'change'; readonly text: string }
  | { readonly kind: 'text'; readonly text: string };

export interface PlanQuestionJson {
  readonly planId: string;
  readonly key: string;
  /** Asking order within the plan, from 1. */
  readonly seq: number;
  readonly status: PlanQuestionStatusJson;
  /** Counts the card's wordings, from 1. An answer names the one it saw. */
  readonly cardRevision: number;
  readonly card: PlanCardJson;
  readonly answer: PlanAnswerJson | null;
  readonly note: string | null;
  readonly answeredBy: PlanAnswererJson | null;
  readonly askedAt: string;
  readonly answeredAt: string | null;
  readonly parkedAt: string | null;
}

/** A card list the deck cannot show: a page bug, never an owner's problem. */
export class PlanDeckError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PlanDeckError';
  }
}

/** What the owner has put on a card and not sent yet. */
export interface CardDraft {
  /** The card kind the choice and words were made for: a card reworded into
   * another kind starts its choice and words again (the note stays). */
  readonly kind: PlanCardKindJson;
  /** The wording the choice and words were made for: off screen, a newer
   * one starts them again (the note stays) and the card says it changed. */
  readonly cardRevision: number;
  /** An option id, `keep` or `change`; null is the card's own default
   * (Margo's pick, or keep), so a reworded pick is followed until the owner
   * chooses. */
  readonly choice: string | null;
  /** A `keep` card's "what instead", or an `open` card's answer. */
  readonly words: string;
  /** The "Add context or ask" box. */
  readonly note: string;
  /** The answer on record this draft was started to change (`answerOnRecord`),
   * or null when it was started while the card waited: only a change to the
   * answer still on record is kept for a later sitting. */
  readonly changing: string | null;
}

export interface ParkMark {
  readonly key: string;
  /** The wording that was parked: Margo rewording a card unparks it. */
  readonly cardRevision: number;
}

export interface SittingAnswer {
  readonly key: string;
  /** The card as it was answered. */
  readonly question: PlanQuestionJson;
  readonly answer: PlanAnswerJson;
  readonly note: string | null;
}

export type DeckAction = 'answer' | 'park' | 'ask';

export interface CardNotice {
  readonly tone: 'refused' | 'problem' | 'info';
  readonly text: string;
  /** The refusal code, when the line reports one. */
  readonly code: string | null;
  /** The wording the line was about. */
  readonly cardRevision: number;
  /** It says that something the owner put on the card is gone. */
  readonly lost?: true;
}

export interface PlanDeckState {
  /** The page's latest cards, every status. */
  readonly questions: readonly PlanQuestionJson[];
  /** The card being shown, pinned while the owner is on it; null once the
   * deck is empty (the end screen). */
  readonly current: string | null;
  /** An answer reopened with Change: one of this sitting, or the answered
   * card the deck was opened at ("Change my answer" on a step of the flow). */
  readonly editing: string | null;
  readonly drafts: Readonly<Record<string, CardDraft>>;
  /** Cards parked in this sitting, oldest first: the very back of the deck. */
  readonly parkedHere: readonly ParkMark[];
  /** Every card that waited in this sitting, or that the deck was opened at,
   * with when it was parked as last seen waiting: answered, it keeps its
   * place in the list (`deckPlaces`). */
  readonly held: Readonly<Record<string, string | null>>;
  /** Answers given in this sitting, in the order given. */
  readonly answeredHere: readonly SittingAnswer[];
  readonly notices: Readonly<Record<string, CardNotice>>;
  /** A handler still running: the deck takes nothing else meanwhile. */
  readonly busy: { readonly key: string; readonly action: DeckAction } | null;
}

/** Why the shown card no longer takes an answer. */
export type GoneReason =
  | { readonly kind: 'withdrawn' }
  | { readonly kind: 'answered'; readonly by: PlanAnswererJson; readonly says: string };

export type DeckScreen =
  | {
    readonly kind: 'card';
    readonly question: PlanQuestionJson;
    /** `ask`: a deck card; `change`: an answer reopened (of this sitting, or
     * the answered card the deck was opened at); `read`: a decision board
     * already answered, which takes no change. */
    readonly mode: 'ask' | 'change' | 'read';
    readonly gone: GoneReason | null;
    /** 1-based place of the shown card in `deckPlaces`. */
    readonly position: number;
    /** How many places `deckPlaces` has. */
    readonly total: number;
    /** The deck's last card: no stack drawn behind it. */
    readonly last: boolean;
  }
  | { readonly kind: 'end'; readonly answers: readonly SittingAnswer[] };

/** `waiting` and `parked` take an answer; `gone` is the shown card once
 * Margo took it back. */
export type DeckPlaceStatus = 'waiting' | 'parked' | 'answered' | 'gone';

/** One question of the sitting, in the order the deck shows them. */
export interface DeckPlace {
  readonly key: string;
  readonly question: PlanQuestionJson;
  readonly status: DeckPlaceStatus;
}

const STATUSES: readonly string[] = ['open', 'answered', 'withdrawn'];

function checkQuestions(questions: readonly PlanQuestionJson[]): void {
  const keys = new Set<string>();
  const plans = new Set<string>();
  for (const question of questions) {
    if (keys.has(question.key)) throw new PlanDeckError(`the deck was given card "${question.key}" twice; hand it each card once`);
    if (!STATUSES.includes(question.status)) {
      throw new PlanDeckError(`card "${question.key}" has status "${String(question.status)}"; expected open, answered or withdrawn`);
    }
    keys.add(question.key);
    plans.add(question.planId);
  }
  if (plans.size > 1) throw new PlanDeckError(`the deck was given cards of ${plans.size} plans (${[...plans].join(', ')}); a deck shows one plan`);
}

function find(state: PlanDeckState, key: string): PlanQuestionJson | undefined {
  return state.questions.find((question) => question.key === key);
}

function answeredHere(state: PlanDeckState, key: string): SittingAnswer | undefined {
  return state.answeredHere.find((entry) => entry.key === key);
}

function without<T>(record: Readonly<Record<string, T>>, key: string): Readonly<Record<string, T>> {
  const { [key]: _dropped, ...rest } = record;
  return rest;
}

/** An `options` card shown as a decision board (#745): its answer is an
 * approval, so it is never changed from the deck. */
export function isBoard(card: PlanCardJson): boolean {
  return card.kind === 'options' && card.board !== undefined;
}

/** The questions of this sitting in deck order: never-parked ones in asking
 * order, then the ones parked before this sitting (oldest park first), then
 * the ones parked in this sitting, in the order parked. An answered one
 * keeps its place; so does the shown card once Margo takes it back, until
 * the owner moves on. */
export function deckPlaces(state: PlanDeckState): readonly DeckPlace[] {
  const parkIndex = (question: PlanQuestionJson, waits: boolean): number => state.parkedHere
    .findIndex((mark) => mark.key === question.key && (!waits || mark.cardRevision === question.cardRevision));
  const listed = new Set(state.questions.map((question) => question.key));
  const unlisted = state.answeredHere.filter((entry) => !listed.has(entry.key)).map((entry) => entry.question);
  return [...state.questions, ...unlisted]
    .flatMap((question) => {
      const { key } = question;
      const answered = answeredHere(state, key) !== undefined || (question.status === 'answered' && key in state.held);
      const waits = question.status === 'open' && !answered;
      if (!answered && !waits && key !== state.current) return [];
      const park = parkIndex(question, waits);
      const parkedAt = waits ? question.parkedAt : state.held[key] ?? null;
      const rank = park >= 0 ? 2 : parkedAt !== null ? 1 : 0;
      const status: DeckPlaceStatus = answered ? 'answered' : !waits ? 'gone' : rank > 0 ? 'parked' : 'waiting';
      return [{ place: { key, question, status }, rank, park, parkedAt: parkedAt ?? '' }];
    })
    .sort((a, b) => {
      if (a.rank !== b.rank) return a.rank - b.rank;
      if (a.rank === 2) return a.park - b.park;
      if (a.rank === 1 && a.parkedAt !== b.parkedAt) return a.parkedAt < b.parkedAt ? -1 : 1;
      return a.place.question.seq - b.place.question.seq;
    })
    .map((entry) => entry.place);
}

function takesAnswer(place: DeckPlace): boolean {
  return place.status === 'waiting' || place.status === 'parked';
}

/** The open cards in deck order. Answers of this sitting are out even
 * before the page's cards say so. */
export function deckOrder(state: PlanDeckState): readonly PlanQuestionJson[] {
  return deckPlaces(state).filter(takesAnswer).map((place) => place.question);
}

/** The next question that waits after `key` in `places`, then round to the
 * ones before it, `key` itself last; null when none waits. */
function nextAfter(places: readonly DeckPlace[], key: string): string | null {
  const at = places.findIndex((place) => place.key === key);
  return [...places.slice(at + 1), ...places.slice(0, at + 1)].find(takesAnswer)?.key ?? null;
}

/** `held` with every card that waits now. */
function holding(held: PlanDeckState['held'], questions: readonly PlanQuestionJson[]): PlanDeckState['held'] {
  return { ...held, ...Object.fromEntries(questions.filter((question) => question.status === 'open').map((question) => [question.key, question.parkedAt])) };
}

/** A new sitting. `drafts` and `notices`: what the owner typed in an
 * earlier sitting of this plan and did not send, and the lines left on its
 * cards (an answer refused after that deck closed among them); a closed deck
 * never drops typed words. A card Margo changed since says so. `startAt`:
 * the card the sitting opens on (the Blueprint opens the deck at a step's
 * card), in place of the first that waits; a key that is no card is a page
 * bug, refused. A card that waits opens to be answered; an answered one
 * opens to be changed, filled in as it was answered ("Keep my answer" goes
 * on to the cards that wait). */
export function createDeck(
  questions: readonly PlanQuestionJson[],
  drafts: Readonly<Record<string, CardDraft>> = {},
  notices: Readonly<Record<string, CardNotice>> = {},
  startAt: string | null = null,
): PlanDeckState {
  if (startAt !== null && !questions.some((question) => question.key === startAt && question.status !== 'withdrawn')) {
    throw new PlanDeckError(`createDeck: startAt "${startAt}" is not a card the deck holds (one that waits or is answered)`);
  }
  checkQuestions(questions);
  // A line about an incomplete answer is for the sitting it was made in.
  const kept = Object.fromEntries(Object.entries(notices).filter(([, notice]) => notice.tone !== 'problem'));
  const empty: PlanDeckState = {
    questions, current: null, editing: null, drafts, parkedHere: [], held: holding({}, questions), answeredHere: [], notices: kept, busy: null,
  };
  const caughtUp: PlanDeckState = { ...empty, ...catchUp(empty, null) };
  const first = deckOrder(caughtUp)[0]?.key ?? null;
  const answered = startAt === null ? undefined : questions.find((question) => question.key === startAt && question.status === 'answered');
  if (answered === undefined || answered.answer === null) return { ...caughtUp, current: startAt ?? first };
  const opened: PlanDeckState = { ...caughtUp, held: { ...caughtUp.held, [answered.key]: answered.parkedAt } };
  const change = openChange(caughtUp, answered, answered.answer, answered.note, answered.answeredBy);
  return {
    ...opened,
    drafts: change.drafts,
    // A change taken up again starts this sitting without its old line.
    notices: change.drafts === caughtUp.drafts ? without(change.notices, answered.key) : change.notices,
    current: nextAfter(deckPlaces(opened), answered.key),
    editing: answered.key,
  };
}

/** Plain words for an answer, as the end screen and the announcements say it. */
export function describeAnswer(card: PlanCardJson, answer: PlanAnswerJson): string {
  switch (answer.kind) {
    case 'option':
      return card.options.find((option) => option.id === answer.optionId)?.label ?? answer.optionId;
    case 'your-call': {
      const pick = card.options.find((option) => option.id === card.recommendedOption)?.label ?? card.keep;
      return pick === null ? `${PLANNER_NAME}'s call` : `${pick} · ${PLANNER_NAME}'s call`;
    }
    case 'keep':
      return `${card.keep ?? ''} · kept`;
    case 'change':
      return `Change to: ${answer.text}`;
    case 'text':
      return answer.text;
  }
}

export function deckScreen(state: PlanDeckState): DeckScreen {
  const places = deckPlaces(state);
  const placeOf = (key: string): { readonly position: number; readonly total: number } => ({
    position: places.findIndex((place) => place.key === key) + 1, total: places.length,
  });
  if (state.editing !== null) {
    // An answer of this sitting, or the answered card the deck opened at.
    const question = find(state, state.editing) ?? answeredHere(state, state.editing)?.question;
    if (question === undefined) throw new PlanDeckError(`card "${state.editing}" is being changed but is not among the deck's cards`);
    return { kind: 'card', question, mode: isBoard(question.card) ? 'read' : 'change', gone: null, ...placeOf(question.key), last: true };
  }
  if (state.current === null) return { kind: 'end', answers: state.answeredHere };
  const question = find(state, state.current);
  if (question === undefined) throw new PlanDeckError(`the shown card "${state.current}" is not among the deck's cards`);
  const inFlight = state.busy?.key === question.key && state.busy.action === 'answer';
  const gone: GoneReason | null = question.status === 'open' || inFlight ? null
    : question.status === 'withdrawn' || question.answer === null ? { kind: 'withdrawn' }
      : { kind: 'answered', by: question.answeredBy ?? 'owner', says: describeAnswer(question.card, question.answer) };
  const last = !places.some((place) => place.key !== question.key && takesAnswer(place));
  return { kind: 'card', question, mode: 'ask', gone, ...placeOf(question.key), last };
}

/** The question on screen, or null on the end screen. */
function shown(state: PlanDeckState): PlanQuestionJson | null {
  const screen = deckScreen(state);
  return screen.kind === 'card' ? screen.question : null;
}

function blankDraft(question: PlanQuestionJson): CardDraft {
  return { kind: question.card.kind, cardRevision: question.cardRevision, choice: null, words: '', note: '', changing: null };
}

/** The owner's draft for a card, read against the card as it is now: made
 * for another kind or an older wording, only its note still applies. */
export function draftFor(state: PlanDeckState, question: PlanQuestionJson): CardDraft {
  const draft = state.drafts[question.key];
  if (draft === undefined) return blankDraft(question);
  const current = draft.kind === question.card.kind && draft.cardRevision >= question.cardRevision;
  return current ? draft : { ...blankDraft(question), note: draft.note };
}

/** The choice shown as selected: the owner's, else Margo's pick (`keep` on
 * a keep card); null on an open card. */
export function selectedChoice(question: PlanQuestionJson, draft: CardDraft): string | null {
  const { card } = question;
  if (card.kind === 'options' || card.kind === 'conflict') {
    const choices = choicesOf(card);
    const chosen = draft.kind === card.kind && draft.choice !== null && choices.includes(draft.choice) ? draft.choice : null;
    const pick = card.recommendedOption !== null && choices.includes(card.recommendedOption) ? card.recommendedOption : null;
    // On a conflict card the first option (GC's "Leave the plan as it is"
    // when Margo has not picked) is the default, never "Change the plan".
    const first = card.kind === 'conflict' ? (card.options[0]?.id ?? choices[0] ?? null) : (choices[0] ?? null);
    return chosen ?? pick ?? first;
  }
  if (card.kind === 'keep') return draft.kind === card.kind && draft.choice === 'change' ? 'change' : 'keep';
  return null;
}

/** The choices keys 1, 2, … pick, in the order shown. A conflict card also
 * lets the owner say how the plan should change, unlike an options card;
 * "Leave the plan as it is" stays the last choice shown. */
export function choicesOf(card: PlanCardJson): readonly string[] {
  if (card.kind === 'options') return card.options.map((option) => option.id);
  if (card.kind === 'conflict') {
    const others = card.options.filter((option) => option.id !== 'leave').map((option) => option.id);
    const leave = card.options.find((option) => option.id === 'leave');
    return leave === undefined ? [...others, 'change'] : [...others, 'change', leave.id];
  }
  if (card.kind === 'keep') return ['keep', 'change'];
  return [];
}

function withDraft(state: PlanDeckState, question: PlanQuestionJson, change: Partial<Omit<CardDraft, 'kind'>>): PlanDeckState {
  const before = draftFor(state, question);
  // A handler that settles late carries the wording it was sent for: a
  // newer one the draft already follows stays.
  const draft = { ...before, ...change, cardRevision: Math.max(before.cardRevision, question.cardRevision) };
  const notice = state.notices[question.key];
  // A line about the answer being incomplete goes once the owner acts on it.
  const notices = notice?.tone === 'problem' ? without(state.notices, question.key) : state.notices;
  return { ...state, drafts: { ...state.drafts, [question.key]: draft }, notices };
}

/** Select a choice on the shown card (an option id, `keep` or `change`). */
export function choose(state: PlanDeckState, choice: string): PlanDeckState {
  const question = shown(state);
  if (question === null || state.busy !== null || !choicesOf(question.card).includes(choice)) return state;
  return withDraft(state, question, { choice });
}

/** Key 1 is the first choice shown, 2 the second, and so on. */
export function chooseNumber(state: PlanDeckState, number: number): PlanDeckState {
  const question = shown(state);
  if (question === null) return state;
  const choice = choicesOf(question.card)[number - 1];
  return choice === undefined ? state : choose(state, choice);
}

export function setWords(state: PlanDeckState, words: string): PlanDeckState {
  const question = shown(state);
  return question === null ? state : withDraft(state, question, { words });
}

export function setNote(state: PlanDeckState, note: string): PlanDeckState {
  const question = shown(state);
  return question === null ? state : withDraft(state, question, { note });
}

export type PendingAnswer =
  | { readonly ok: true; readonly answer: PlanAnswerJson; readonly note: string | null }
  | { readonly ok: false; readonly problem: string };

/** On an open card the box only asks: the answer is already the owner's words. */
export function boxIsNote(card: PlanCardJson): boolean {
  return card.kind !== 'open';
}

function noteOf(card: PlanCardJson, draft: CardDraft): string | null {
  const note = draft.note.trim();
  return boxIsNote(card) && note !== '' ? note : null;
}

/** What "Lock it in" sends for the shown card, or what is missing. */
export function pendingAnswer(state: PlanDeckState): PendingAnswer {
  const question = shown(state);
  if (question === null) return { ok: false, problem: 'There is no card to answer.' };
  const draft = draftFor(state, question);
  const { card } = question;
  const note = noteOf(card, draft);
  const words = draft.words.trim();
  if (card.kind === 'options') {
    const optionId = selectedChoice(question, draft);
    if (optionId === null) return { ok: false, problem: 'Choose one of the options first.' };
    return { ok: true, answer: { kind: 'option', optionId }, note };
  }
  if (card.kind === 'conflict') {
    const choice = selectedChoice(question, draft);
    if (choice === 'change') {
      if (words === '') return { ok: false, problem: 'Say how the plan should change, in your own words.' };
      return { ok: true, answer: { kind: 'change', text: words }, note };
    }
    if (choice === null) return { ok: false, problem: 'Choose one of the options first.' };
    return { ok: true, answer: { kind: 'option', optionId: choice }, note };
  }
  if (card.kind === 'keep') {
    if (selectedChoice(question, draft) === 'keep') return { ok: true, answer: { kind: 'keep' }, note };
    if (words === '') return { ok: false, problem: `Say what to change it to, or keep ${PLANNER_NAME}'s.` };
    return { ok: true, answer: { kind: 'change', text: words }, note };
  }
  if (words === '') return { ok: false, problem: `Write your answer first, or leave it to ${PLANNER_NAME}.` };
  return { ok: true, answer: { kind: 'text', text: words }, note };
}

/** "Your call, Margo": her pick, her assumption or her judgement stands. */
export function yourCallAnswer(state: PlanDeckState): PendingAnswer {
  const question = shown(state);
  if (question === null) return { ok: false, problem: 'There is no card to answer.' };
  return { ok: true, answer: { kind: 'your-call' }, note: noteOf(question.card, draftFor(state, question)) };
}

/** Show why "Lock it in" sent nothing. */
export function withProblem(state: PlanDeckState, problem: string): PlanDeckState {
  const question = shown(state);
  if (question === null) return state;
  return { ...state, notices: { ...state.notices, [question.key]: { tone: 'problem', text: problem, code: null, cardRevision: question.cardRevision } } };
}

export function beginAction(state: PlanDeckState, key: string, action: DeckAction): PlanDeckState {
  if (state.busy !== null) throw new PlanDeckError(`card "${key}" was sent while card "${state.busy.key}" was still being sent`);
  return { ...state, busy: { key, action } };
}

function nextCurrent(state: PlanDeckState): string | null {
  return deckOrder(state)[0]?.key ?? null;
}

/** Show another question of the sitting (a dot, Previous or Next, #820). It
 * answers and parks nothing and changes no order; what the owner chose or
 * typed stays on both cards. A question that waits opens to be answered, an
 * answered one as Change opens it (a decision board to read only), and
 * after that the owner is back at the card they left. */
export function jumpTo(state: PlanDeckState, key: string): PlanDeckState {
  const places = deckPlaces(state);
  const target = places.find((place) => place.key === key);
  if (state.busy !== null || target === undefined) return state;
  if (shown(state)?.key === key && (state.editing !== null || takesAnswer(target))) return state;
  if (target.status !== 'answered') return { ...state, current: key, editing: null };
  const left = places.find((place) => place.key === state.current);
  // A card that takes no answer any more is not come back to.
  const current = state.current === null || (left !== undefined && takesAnswer(left)) ? state.current : nextAfter(places, state.current);
  return startChange({ ...state, current }, key);
}

/** The answer is recorded: the card keeps its place, answered, and the next
 * question that waits after it is up, then round to the ones skipped. A
 * changed answer goes back to the card the owner was on. */
export function answerSaved(state: PlanDeckState, question: PlanQuestionJson, answer: PlanAnswerJson, note: string | null): PlanDeckState {
  const entry: SittingAnswer = { key: question.key, question, answer, note };
  const answers = answeredHere(state, question.key) === undefined
    ? [...state.answeredHere, entry]
    : state.answeredHere.map((existing) => (existing.key === question.key ? entry : existing));
  const next: PlanDeckState = {
    ...state,
    busy: null,
    editing: state.editing === question.key ? null : state.editing,
    answeredHere: answers,
    drafts: settledDrafts(state, question, answer, note, 'owner'),
    notices: without(state.notices, question.key),
  };
  return { ...next, current: state.current === question.key || state.current === null ? nextAfter(deckPlaces(next), question.key) : state.current };
}

/** The card went to the back of the deck; the one after it is up. Its draft
 * stays for when it comes round again. */
export function parkSaved(state: PlanDeckState, question: PlanQuestionJson): PlanDeckState {
  const next: PlanDeckState = {
    ...state,
    busy: null,
    notices: without(state.notices, question.key),
    parkedHere: [...state.parkedHere.filter((mark) => mark.key !== question.key), { key: question.key, cardRevision: question.cardRevision }],
  };
  // The next one after the place it had, before it went to the back: the
  // page may have read it as parked already, so the card as it was sent.
  const sent = { ...state, questions: state.questions.map((entry) => (entry.key === question.key ? question : entry)) };
  return { ...next, current: nextAfter(deckPlaces(sent), question.key) };
}

function askedLine(text: string): string {
  return `You asked ${PLANNER_NAME}: “${text}” She answers in the conversation; this card stays open.`;
}

/**
 * The line a handler leaves when it settles. Margo may have reworded the
 * card while it ran: the card on screen kept the owner's choice and said it
 * changed, so the line still says so, about the new wording (a line about
 * the old one would go at the next read, and the choice made for it would
 * be sent without a word).
 */
function settledNotice(state: PlanDeckState, question: PlanQuestionJson, notice: Omit<CardNotice, 'cardRevision'>): CardNotice {
  const latest = find(state, question.key);
  if (latest === undefined || latest.cardRevision <= question.cardRevision) return { ...notice, cardRevision: question.cardRevision };
  return { ...notice, text: `${notice.text} ${PLANNER_NAME} changed this card meanwhile. Read it again before you answer.`, cardRevision: latest.cardRevision };
}

/** The words went to Margo as a question: the box empties, the card stays. */
export function askSent(state: PlanDeckState, question: PlanQuestionJson, text: string): PlanDeckState {
  const drafted = withDraft({ ...state, busy: null }, question, { note: '' });
  const notice = settledNotice(drafted, question, { tone: 'info', text: askedLine(text), code: null });
  return { ...drafted, notices: { ...drafted.notices, [question.key]: notice } };
}

/** A question an earlier sitting of this plan sent about this card reached
 * Margo after this deck opened with its words: they leave the box if it
 * still holds them, and the card says she was asked. */
export function askedBefore(state: PlanDeckState, question: PlanQuestionJson, text: string): PlanDeckState {
  const draft = state.drafts[question.key];
  const drafts = draft !== undefined && draft.note.trim() === text ? { ...state.drafts, [question.key]: { ...draft, note: '' } } : state.drafts;
  const notice = settledNotice(state, question, { tone: 'info', text: askedLine(text), code: null });
  return { ...state, drafts, notices: { ...state.notices, [question.key]: notice } };
}

/** The refusal codes the routes give a deck action (docs/PLAN-ROOM.md). */
export const DECK_REFUSAL_CODES = ['question_changed', 'question_withdrawn', 'question_answered', 'plan_archived'] as const;

function codeOf(error: unknown): string | null {
  if (typeof error !== 'object' || error === null) return null;
  const code = (error as { readonly code?: unknown }).code;
  return typeof code === 'string' && code !== '' ? code : null;
}

const NOT_SAVED: Readonly<Record<DeckAction, string>> = {
  answer: 'your answer was not saved',
  park: 'the card was not parked',
  ask: `your question did not reach ${PLANNER_NAME}`,
};

/** `dropped`: what the new wording set back (see `droppedFor`), said too. */
function rewordedLine(arrived: boolean, dropped: string | null = null): string {
  return arrived
    ? `${PLANNER_NAME} reworded this card while you were on it, so your answer was not saved${dropped === null ? '' : ` and ${dropped}`}. This is the new wording: answer it again.`
    : `${PLANNER_NAME} reworded this card while you were on it, so your answer was not saved. The new wording shows here as soon as it arrives.`;
}

/** The line a refused handler leaves on its card, in plain words. A
 * rejection without a known code is a failure to get through. */
export function refusalLine(action: DeckAction, error: unknown): string {
  const code = codeOf(error);
  const notSaved = NOT_SAVED[action];
  switch (code) {
    case 'question_changed':
      return action === 'answer' ? rewordedLine(false)
        : `${PLANNER_NAME} reworded this card while you were on it, so ${notSaved}. The new wording shows here as soon as it arrives.`;
    case 'question_withdrawn':
      return `${PLANNER_NAME} took this card back, so ${notSaved}. There is nothing to answer here now.`;
    case 'question_answered':
      return `This card already has an answer, so ${notSaved}. Change it from the end of the deck.`;
    case 'plan_archived':
      return `This plan is archived and takes no more changes, so ${notSaved}.`;
    // No code, a network failure, or the page's client saying no answer
    // came back at all (`plan_unreachable`, ./plan-client.ts).
    case null:
    case 'network':
    case 'plan_unreachable':
      return `That did not reach Gru Command, so ${notSaved}. Check the connection and try again.`;
    default: {
      const detail = error instanceof Error && error.message.trim() !== '' ? ` (${error.message.trim()})` : '';
      return `Gru Command did not take that, so ${notSaved}${detail}.`;
    }
  }
}

/** A handler rejected: the card stays where it is, with a line saying what
 * happened. The owner's words stay in their fields. */
export function actionRefused(state: PlanDeckState, question: PlanQuestionJson, action: DeckAction, error: unknown): PlanDeckState {
  const code = codeOf(error);
  // The new wording may have arrived while the handler ran.
  const latest = find(state, question.key);
  const arrived = code === 'question_changed' && latest !== undefined && latest.cardRevision > question.cardRevision;
  const notice: CardNotice = arrived
    ? { tone: 'refused', text: rewordedLine(true), code, cardRevision: latest.cardRevision }
    : settledNotice(state, question, { tone: 'refused', text: refusalLine(action, error), code });
  return { ...state, busy: null, notices: { ...state.notices, [question.key]: notice } };
}

/** One answer as recorded, to tell it from any other: what it says, its
 * note and who gave it. */
function answerOnRecord(answer: PlanAnswerJson, note: string | null, by: string | null): string {
  return JSON.stringify([answer, note, by]);
}

function draftFromAnswer(question: PlanQuestionJson, answer: PlanAnswerJson, note: string | null, changing: string | null): CardDraft {
  const base = { ...blankDraft(question), note: note ?? '', changing };
  switch (answer.kind) {
    case 'option':
      return { ...base, choice: answer.optionId };
    case 'keep':
      return { ...base, choice: 'keep' };
    case 'change':
      return { ...base, choice: 'change', words: answer.text };
    case 'text':
      return { ...base, words: answer.text };
    case 'your-call':
      return base;
  }
}

/** The draft as a change to the answer `changing` names fills it in; blank
 * for one made while the card waited. */
function filledFor(question: PlanQuestionJson, changing: string | null): CardDraft {
  if (changing === null) return blankDraft(question);
  const [answer, note] = JSON.parse(changing) as [PlanAnswerJson, string | null, string | null];
  return draftFromAnswer(question, answer, note, changing);
}

/**
 * Open an answer to change it: the draft it starts from, and the card's
 * line. A change already begun to this very answer, on the card as it reads
 * now, is taken up again with its line. Else the answer is filled in as it
 * stands, and what the owner had put on the card before it was recorded is
 * never lost without a word (#820): their own note, and words that still
 * have a field, stay to be sent as a change; a pick, or words that have
 * none, give way, and the line says so.
 */
function openChange(
  state: PlanDeckState, question: PlanQuestionJson, answer: PlanAnswerJson, note: string | null, by: PlanAnswererJson | null,
): Pick<PlanDeckState, 'drafts' | 'notices'> {
  const { key, card } = question;
  const earlier = state.drafts[key];
  const record = answerOnRecord(answer, note, by);
  if (earlier !== undefined && earlier.cardRevision === question.cardRevision && earlier.changing === record) {
    return { drafts: state.drafts, notices: state.notices };
  }
  const recorded = draftFromAnswer(question, answer, note, record);
  // What a rewording set back before that is still said.
  const lost = state.notices[key]?.lost === true ? state.notices[key] : undefined;
  if (earlier === undefined || isBoard(card)) return { drafts: { ...state.drafts, [key]: recorded }, notices: without(state.notices, key) };
  const now = draftFor(state, question);
  const filled = filledFor(question, now.changing);
  const ownNote = now.note.trim() !== '' && now.note !== filled.note && now.note !== recorded.note;
  const wrote = now.words.trim() !== '' && now.words !== filled.words && now.words !== recorded.words;
  // Words show on an open card, or under "change"; behind another choice
  // they wait there, unless the recorded answer fills that field.
  const ownWords = wrote && (card.kind === 'open' || now.choice === 'change' || recorded.words === '');
  const ownChange = ownWords && now.choice === 'change';
  const shownWords = ownWords && (card.kind === 'open' || ownChange);
  const draft: CardDraft = {
    ...recorded,
    ...(ownWords ? { words: now.words } : {}),
    ...(ownChange ? { choice: 'change' } : {}),
    ...(ownNote ? { note: now.note } : {}),
  };
  const picked = now.choice !== null && now.choice !== filled.choice && selectedChoice(question, now) !== selectedChoice(question, draft);
  const drafts = { ...state.drafts, [key]: draft };
  if (!ownNote && !wrote && !picked && lost === undefined) return { drafts, notices: without(state.notices, key) };
  const says = describeAnswer(card, answer);
  const text = [
    ...(lost === undefined ? [] : [lost.text]),
    by === 'planner' ? `${PLANNER_NAME} recorded your answer from the conversation: ${says}.` : `This card was answered somewhere else: ${says}.`,
    // Only what Lock it in would send is said to go with it.
    ...(shownWords ? ['Your own answer is still here: lock it in to change that one.'] : []),
    ...(ownNote && !boxIsNote(card) ? [`Your question is still in the box: Ask ${PLANNER_NAME} sends it.`] : []),
    ...(ownNote && boxIsNote(card) ? [shownWords ? 'Your note goes with it.' : 'Your note is still here: lock it in to send it with the answer chosen here.'] : []),
    ...(ownWords && !shownWords ? [`Your words “${now.words.trim()}” wait under “${card.kind === 'keep' ? 'Change it' : 'Change the plan'}”: choose it to send them.`] : []),
    ...(ownNote && recorded.note !== '' ? [`The note on that answer is: “${recorded.note}”`] : []),
    ...(wrote && !ownWords ? [`Your words “${now.words.trim()}” were replaced by that answer.`] : []),
    ...(picked ? ['Your earlier pick was replaced by that answer.'] : []),
  ].join(' ');
  return { drafts, notices: { ...state.notices, [key]: { tone: 'info', text, code: null, cardRevision: question.cardRevision } } };
}

/** The answer the deck knows a card by: given in this sitting, else the one
 * on record. */
function answerOf(state: PlanDeckState, key: string): { readonly question: PlanQuestionJson; readonly answer: PlanAnswerJson; readonly note: string | null; readonly by: PlanAnswererJson | null } | null {
  const entry = answeredHere(state, key);
  const question = find(state, key) ?? entry?.question;
  const answer = entry?.answer ?? question?.answer ?? null;
  if (question === undefined || answer === null) return null;
  return entry === undefined ? { question, answer, note: question.note, by: question.answeredBy } : { question, answer, note: entry.note, by: 'owner' };
}

/** The drafts once a card's answer is settled: its draft goes. A question
 * still in an open card's box was no part of the answer, so it stays with
 * the answer as it stands, for when the owner opens it again (#820). */
function settledDrafts(state: PlanDeckState, question: PlanQuestionJson, answer: PlanAnswerJson, note: string | null, by: PlanAnswererJson | null): PlanDeckState['drafts'] {
  const drafts = without(state.drafts, question.key);
  if (boxIsNote(question.card)) return drafts;
  const draft = draftFor(state, question);
  if (draft.note.trim() === '' || draft.note === filledFor(question, draft.changing).note) return drafts;
  return { ...drafts, [question.key]: { ...draftFromAnswer(question, answer, note, answerOnRecord(answer, note, by)), note: draft.note } };
}

/** Change: reopen an answer, filled in as it was answered, or as the owner
 * left a change they began. */
export function startChange(state: PlanDeckState, key: string): PlanDeckState {
  const known = answerOf(state, key);
  if (known === null || state.busy !== null) return state;
  return { ...state, ...openChange(state, known.question, known.answer, known.note, known.by), editing: key };
}

/** Keep the answer as it was and go back. */
export function cancelChange(state: PlanDeckState): PlanDeckState {
  if (state.editing === null || state.busy !== null) return state;
  const known = answerOf(state, state.editing);
  const drafts = known === null ? without(state.drafts, state.editing) : settledDrafts(state, known.question, known.answer, known.note, known.by);
  const next = { ...state, editing: null, drafts, notices: without(state.notices, state.editing) };
  // Change was opened from the end screen: a card Margo asked meanwhile is
  // up next, not hidden behind "Deck cleared".
  return next.current === null ? { ...next, current: nextAfter(deckPlaces(next), state.editing) } : next;
}

/** Move on from a card that no longer takes an answer. What the owner put
 * on one answered elsewhere stays for when they open that answer. */
export function skipGone(state: PlanDeckState): PlanDeckState {
  const screen = deckScreen(state);
  if (screen.kind !== 'card' || screen.gone === null || state.busy !== null) return state;
  const key = screen.question.key;
  if (screen.gone.kind === 'answered') return { ...state, current: nextAfter(deckPlaces(state), key) };
  return { ...state, drafts: without(state.drafts, key), notices: without(state.notices, key), current: nextAfter(deckPlaces(state), key) };
}

/** What a newer wording set back of a draft made for an older one, in
 * words for the card's line; null when the draft chose and wrote nothing
 * (Margo's pick was already the one shown). */
function droppedFor(question: PlanQuestionJson, draft: CardDraft): string | null {
  if (draft.choice === null && draft.words.trim() === '') return null;
  return question.card.kind === 'open' ? 'what you wrote was cleared' : `your earlier pick was set back to ${PLANNER_NAME}'s`;
}

function changedNotice(question: PlanQuestionJson, dropped: string | null = null): CardNotice {
  const text = dropped === null
    ? `${PLANNER_NAME} changed this card. Read it again before you answer.`
    : `${PLANNER_NAME} changed this card, so ${dropped}. Read it again before you answer.`;
  return { tone: 'info', text, code: null, cardRevision: question.cardRevision, ...(dropped === null ? {} : { lost: true as const }) };
}

/**
 * Drafts and lines made for an older wording of their card (reworded, or
 * taken back and asked again under the same key). A draft keeps its note.
 * On the card on screen it keeps its choice and words too, as the owner
 * reads the new wording there; on any other card they go, so Margo's pick
 * shows again, and the card says it changed and what was set back. A
 * refusal for a reworded card says the new wording is here (and what was
 * set back); any other line goes.
 */
function catchUp(state: PlanDeckState, onScreen: string | null): Pick<PlanDeckState, 'drafts' | 'notices'> {
  const byKey = new Map(state.questions.map((question) => [question.key, question]));
  let drafts = state.drafts;
  const dropped = new Map<string, string | null>();
  for (const [key, draft] of Object.entries(state.drafts)) {
    const question = byKey.get(key);
    if (question === undefined || question.cardRevision <= draft.cardRevision) continue;
    const kept = key === onScreen;
    drafts = { ...drafts, [key]: kept ? { ...draft, cardRevision: question.cardRevision } : { ...blankDraft(question), note: draft.note } };
    dropped.set(key, kept ? null : droppedFor(question, draft));
  }
  let notices = state.notices;
  for (const [key, notice] of Object.entries(state.notices)) {
    const question = byKey.get(key);
    if (question === undefined || question.cardRevision <= notice.cardRevision) continue;
    notices = notice.code === 'question_changed'
      ? { ...notices, [key]: { ...notice, text: rewordedLine(true, dropped.get(key) ?? null), cardRevision: question.cardRevision, ...((dropped.get(key) ?? null) === null ? {} : { lost: true as const }) } }
      : without(notices, key);
  }
  for (const [key, lost] of dropped) {
    const question = byKey.get(key);
    if (question !== undefined && notices[key] === undefined) notices = { ...notices, [key]: changedNotice(question, lost) };
  }
  return { drafts, notices };
}

/**
 * The page's cards again (after a stream event or a refusal). New cards
 * join the deck in their place; the card on screen stays on screen, with
 * the owner's choice, words and note. A card reworded since it was parked
 * here is unparked, as the routes do. A card that was reworded says so
 * (see `catchUp`).
 */
export function mergeQuestions(state: PlanDeckState, given: readonly PlanQuestionJson[]): PlanDeckState {
  checkQuestions(given);
  // The card on screen is never lost: one the page no longer lists stays as
  // last seen, taken back.
  const lost = state.current === null || given.some((question) => question.key === state.current) ? undefined : find(state, state.current);
  const questions = lost === undefined ? given : [...given, { ...lost, status: 'withdrawn' as const }];
  const before = shown(state);
  const byKey = new Map(questions.map((question) => [question.key, question]));
  const parkedHere = state.parkedHere.filter((mark) => {
    const question = byKey.get(mark.key);
    if (question === undefined) return false;
    return question.status === 'answered' || (question.status === 'open' && question.cardRevision === mark.cardRevision);
  });
  const caughtUp = catchUp({ ...state, questions }, before?.key ?? null);
  let { notices } = caughtUp;
  const after = before === null ? undefined : byKey.get(before.key);
  if (before !== null && after !== undefined && after.cardRevision > before.cardRevision && notices[before.key] === undefined) {
    notices = { ...notices, [before.key]: changedNotice(after) };
  }
  const merged: PlanDeckState = { ...state, questions, parkedHere, held: holding(state.held, questions), drafts: caughtUp.drafts, notices };
  return merged.current === null && merged.editing === null ? { ...merged, current: nextCurrent(merged) } : merged;
}

export type DeckCommand =
  | { readonly kind: 'choose'; readonly number: number }
  | { readonly kind: 'lock' }
  | { readonly kind: 'box' }
  | { readonly kind: 'your-call' }
  | { readonly kind: 'next' };

/** The deck's keys: 1–4 choose (as many as the card shows), Enter locks it
 * in, C opens the "Add context or ask" box, M answers "Your call, Margo".
 * On a card that no longer takes an answer Enter moves on. */
export function deckKeyCommand(state: PlanDeckState, key: string): DeckCommand | null {
  if (state.busy !== null) return null;
  const screen = deckScreen(state);
  if (screen.kind !== 'card') return null;
  // A decision board owns its own controls: the deck's shortcuts never
  // answer or choose for it (#745).
  if (isBoard(screen.question.card)) return null;
  const lower = key.toLowerCase();
  if (screen.gone !== null) {
    if (key === 'Enter') return { kind: 'next' };
    return lower === 'c' ? { kind: 'box' } : null;
  }
  if (/^[1-9]$/u.test(key)) {
    const number = Number(key);
    return number <= choicesOf(screen.question.card).length ? { kind: 'choose', number } : null;
  }
  if (key === 'Enter') return { kind: 'lock' };
  if (lower === 'c') return { kind: 'box' };
  if (lower === 'm') {
    // A fallback conflict card has no pick to leave to Margo; M does nothing.
    if (screen.question.card.kind === 'conflict' && screen.question.card.recommendedOption === null) return null;
    return { kind: 'your-call' };
  }
  return null;
}

export type StampTone = 'done' | 'call' | 'change' | 'park';
export type FlyDirection = 'right' | 'left' | 'down';

export interface Stamp {
  readonly text: string;
  readonly tone: StampTone;
  readonly fly: FlyDirection;
}

/** The stamp a card gets, and which way it flies off. */
export function stampFor(card: PlanCardJson, answer: PlanAnswerJson | 'park'): Stamp {
  if (answer === 'park') return { text: 'Parked', tone: 'park', fly: 'down' };
  switch (answer.kind) {
    case 'option':
      return { text: answer.optionId === card.recommendedOption ? 'Agreed' : 'Locked in', tone: 'done', fly: 'right' };
    case 'keep':
      return { text: 'Kept', tone: 'done', fly: 'right' };
    case 'change':
      return { text: 'Changed', tone: 'change', fly: 'left' };
    case 'text':
      return { text: 'Noted', tone: 'done', fly: 'right' };
    case 'your-call':
      return { text: `${PLANNER_NAME}'s call`, tone: 'call', fly: 'left' };
  }
}
