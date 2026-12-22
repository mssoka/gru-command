// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PlanCardJson, PlanQuestionJson } from '../lib/plan-deck.js';
import { DECK_FLY_MS, DECK_STAMP_MS, mountPlanDeck, type PlanDeckHandle, type PlanDeckOptions } from './plan-deck.js';

/**
 * The question deck on screen (#693): one card at a time, Margo's pick
 * pre-selected, a stamp and a fly-off before the next card, no motion when
 * the system asks for less, one box that is either a note or a question,
 * and an end screen with Change. Handlers are the page's; a card leaves
 * only once its handler resolved.
 */

const OPTIONS_CARD: PlanCardJson = {
  kind: 'options',
  question: 'Where does the list live?',
  context: 'Both of you need the same list on two phones.',
  tag: 'hard to undo later',
  options: [
    { id: 'shared', label: 'A shared account', consequence: 'Both phones always agree.' },
    { id: 'local', label: 'On each phone', consequence: 'No server.' },
  ],
  recommendedOption: 'shared',
  recommendation: 'A shared account: the only one that keeps both phones in step.',
  keep: null,
};

const KEEP_CARD: PlanCardJson = {
  kind: 'keep',
  question: 'Keep it as a web app?',
  context: 'No app store needed.',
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
    planId: 'plan-0123456789ab', key, seq, status: 'open', cardRevision: 1, card, answer: null, note: null,
    answeredBy: null, askedAt: '2026-12-15T10:00:00.000Z', answeredAt: null, parkedAt: null, ...extra,
  };
}

const DATA = question('data-storage', 1, OPTIONS_CARD);
const WEB = question('web-app', 2, KEEP_CARD);
const NEVER = question('never', 3, OPEN_CARD);

interface Mounted {
  readonly deck: PlanDeckHandle;
  readonly root: HTMLElement;
  readonly onAnswer: ReturnType<typeof vi.fn<PlanDeckOptions['onAnswer']>>;
  readonly onPark: ReturnType<typeof vi.fn<PlanDeckOptions['onPark']>>;
  readonly onAsk: ReturnType<typeof vi.fn<PlanDeckOptions['onAsk']>>;
  readonly onClose: ReturnType<typeof vi.fn<PlanDeckOptions['onClose']>>;
}

function mount(questions: readonly PlanQuestionJson[], extra: Partial<PlanDeckOptions> = {}): Mounted {
  const root = document.createElement('div');
  document.body.append(root);
  const onAnswer = vi.fn<PlanDeckOptions['onAnswer']>(() => Promise.resolve());
  const onPark = vi.fn<PlanDeckOptions['onPark']>(() => Promise.resolve());
  const onAsk = vi.fn<PlanDeckOptions['onAsk']>(() => Promise.resolve());
  const onClose = vi.fn<PlanDeckOptions['onClose']>();
  const deck = mountPlanDeck(root, { planName: 'Pantry Pal', questions, hasFlow: false, onShowFlow: () => undefined, onAnswer, onPark, onAsk, onClose, ...extra });
  return { deck, root, onAnswer, onPark, onAsk, onClose };
}

function q<T extends HTMLElement = HTMLElement>(selector: string): T {
  const node = document.querySelector<T>(selector);
  if (node === null) throw new Error(`missing ${selector}`);
  return node;
}

function buttonNamed(name: string): HTMLButtonElement {
  const found = [...document.querySelectorAll<HTMLButtonElement>('.plan-deck button')].find((node) => node.textContent?.trim() === name);
  if (found === undefined) throw new Error(`no button "${name}"`);
  return found;
}

function press(key: string, target: EventTarget = q('.plan-deck__card'), init: KeyboardEventInit = {}): KeyboardEvent {
  const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init });
  target.dispatchEvent(event);
  return event;
}

function type(field: HTMLInputElement | HTMLTextAreaElement, text: string): void {
  field.value = text;
  field.dispatchEvent(new Event('input', { bubbles: true }));
}

const cards = (): number => document.querySelectorAll('.plan-deck__card').length;
const shownQuestion = (): string | null => q('.plan-deck__question').textContent;
const selectedTile = (): string | undefined => document.querySelector<HTMLElement>('.plan-deck__tile--on')?.dataset['choice'];

/** Let the handler's promise settle, then run the stamp and the flight. */
async function settle(): Promise<void> {
  await vi.advanceTimersByTimeAsync(0);
}

async function flyOff(): Promise<void> {
  await settle();
  await vi.advanceTimersByTimeAsync(DECK_STAMP_MS + DECK_FLY_MS);
}

function reduceMotion(reduce: boolean): void {
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    value: (query: string) => ({ matches: reduce && query === '(prefers-reduced-motion: reduce)', media: query }),
  });
}

beforeEach(() => {
  vi.useFakeTimers();
  reduceMotion(false);
});

afterEach(() => {
  vi.useRealTimers();
  document.body.innerHTML = '';
});

describe('one card at a time', () => {
  it('shows the first card with Margo\'s pick pre-selected and marked', () => {
    mount([NEVER, WEB, DATA]);
    expect(cards()).toBe(1);
    expect(shownQuestion()).toBe('Where does the list live?');
    expect(q('.plan-deck__head .lbl').textContent).toBe('Question 1 of 3');
    expect(q('.plan-deck__title').textContent).toBe('Pantry Pal · Margo has 3 questions for you');
    expect(selectedTile()).toBe('shared');
    expect(q('.plan-deck__tile--on').getAttribute('aria-checked')).toBe('true');
    expect(q('.plan-deck__tile--on .plan-deck__pick').textContent).toBe("Margo's pick");
    expect(q('.plan-deck__says').textContent).toBe('Margo recommends: A shared account: the only one that keeps both phones in step.');
    expect(document.querySelectorAll('.plan-deck__dot').length).toBe(3);
    expect(document.querySelectorAll('.plan-deck__dot--now').length).toBe(1);
  });

  it('agreeing is one tap: the card is stamped, flies off, and the next springs up with the focus', async () => {
    const { onAnswer } = mount([DATA, WEB]);
    q('.plan-deck__card').dispatchEvent(new Event('pointerdown', { bubbles: true }));
    buttonNamed('Lock it in').click();
    expect(onAnswer).toHaveBeenCalledWith(DATA, { kind: 'option', optionId: 'shared' }, null);
    await settle();
    const leaving = q('.plan-deck__card');
    expect(q('.plan-deck__stamp').textContent).toBe('Agreed');
    expect(q('.plan-deck__stamp').classList.contains('plan-deck__stamp--done')).toBe(true);
    expect(leaving.classList.contains('plan-deck__card--thud')).toBe(true);
    // The leaving card keeps what was locked in and is out of reach.
    expect(selectedTile()).toBe('shared');
    expect(leaving.hasAttribute('inert')).toBe(true);
    expect(q('.plan-deck__live').textContent).toBe('Agreed: A shared account');
    await vi.advanceTimersByTimeAsync(DECK_STAMP_MS);
    expect(leaving.classList.contains('plan-deck__card--fly-right')).toBe(true);
    expect(shownQuestion()).toBe('Where does the list live?');
    await vi.advanceTimersByTimeAsync(DECK_FLY_MS);
    expect(cards()).toBe(1);
    expect(shownQuestion()).toBe('Keep it as a web app?');
    expect(q('.plan-deck__head .lbl').textContent).toBe('Question 2 of 2');
    expect(document.activeElement).toBe(q('.plan-deck__card'));
    expect(document.querySelectorAll('.plan-deck__dot--done').length).toBe(1);
  });

  it('waits for the handler: nothing moves and nothing else is sent until it resolves', async () => {
    const { onAnswer, onPark } = mount([DATA, WEB]);
    let resolve: () => void = () => undefined;
    onAnswer.mockImplementationOnce(() => new Promise<void>((done) => { resolve = done; }));
    buttonNamed('Lock it in').click();
    await settle();
    expect(q('.plan-deck__card').getAttribute('aria-busy')).toBe('true');
    expect(document.querySelector('.plan-deck__stamp')).toBeNull();
    buttonNamed('Park it').click();
    press('m');
    expect(onPark).not.toHaveBeenCalled();
    expect(onAnswer).toHaveBeenCalledTimes(1);
    resolve();
    await flyOff();
    expect(shownQuestion()).toBe('Keep it as a web app?');
  });

  it('with reduced motion the next card is up at once, with no stamp to watch', async () => {
    reduceMotion(true);
    mount([DATA, WEB]);
    buttonNamed('Lock it in').click();
    await settle();
    expect(document.querySelector('.plan-deck__stamp')).toBeNull();
    expect(shownQuestion()).toBe('Keep it as a web app?');
    expect(q('.plan-deck__live').textContent).toBe('Agreed: A shared account');
  });
});

describe('keys', () => {
  it('2 chooses the second option and Enter locks it in', async () => {
    const { onAnswer } = mount([DATA]);
    press('2');
    expect(selectedTile()).toBe('local');
    press('Enter');
    expect(onAnswer).toHaveBeenCalledWith(DATA, { kind: 'option', optionId: 'local' }, null);
    await settle();
    expect(q('.plan-deck__stamp').textContent).toBe('Locked in');
  });

  it('M answers "Your call, Margo", with the note', async () => {
    const { onAnswer } = mount([DATA]);
    press('c');
    const box = q<HTMLTextAreaElement>('.plan-deck__box');
    expect(document.activeElement).toBe(box);
    type(box, 'only if it stays cheap');
    press('m');
    expect(onAnswer).toHaveBeenCalledWith(DATA, { kind: 'your-call' }, 'only if it stays cheap');
    await settle();
    expect(q('.plan-deck__stamp').textContent).toBe("Margo's call");
    expect(q('.plan-deck__stamp').classList.contains('plan-deck__stamp--call')).toBe(true);
  });

  it('C opens the "Add context or ask" box and focuses it', () => {
    mount([DATA]);
    expect(q('.plan-deck__talk').hidden).toBe(true);
    press('C');
    expect(q('.plan-deck__talk').hidden).toBe(false);
    expect(document.activeElement).toBe(q('.plan-deck__box'));
    expect(q('.plan-deck__toggle').getAttribute('aria-expanded')).toBe('true');
  });

  it('says under the note box who reads the note and that it stays out of the repository; an open card\'s box only asks and says nothing of it', () => {
    mount([DATA]);
    press('C');
    const who = q('.plan-deck__talk .plan-deck__note-who');
    expect(who.textContent).toBe('Margo and the minions read your note. It stays out of the repository.');
    expect(q('.plan-deck__box').getAttribute('aria-describedby')).toBe(who.id);
    document.body.replaceChildren();
    mount([NEVER]);
    expect(document.querySelectorAll('.plan-deck__note-who')).toHaveLength(0);
  });

  it('typing in a field is typing: numbers and letters stay in it', () => {
    const { onAnswer } = mount([DATA]);
    press('c');
    const box = q<HTMLTextAreaElement>('.plan-deck__box');
    for (const key of ['2', 'm', 'Enter']) expect(press(key, box).defaultPrevented).toBe(false);
    expect(selectedTile()).toBe('shared');
    expect(onAnswer).not.toHaveBeenCalled();
  });

  it('arrow keys move the choice between the tiles', () => {
    mount([DATA]);
    const first = q<HTMLButtonElement>('.plan-deck__tile--on');
    first.focus();
    press('ArrowDown', first);
    expect(selectedTile()).toBe('local');
    expect(document.activeElement).toBe(q('.plan-deck__tile--on'));
    press('ArrowDown', q('.plan-deck__tile--on'));
    expect(selectedTile()).toBe('shared');
  });
});

describe('the stack', () => {
  it('draws the edges of the cards waiting behind under the card, and none behind the last card or the end screen', async () => {
    reduceMotion(true);
    mount([DATA, WEB]);
    const stage = q('.plan-deck__stage');
    expect(stage.classList.contains('plan-deck__stage--stacked')).toBe(true);
    buttonNamed('Lock it in').click();
    await settle();
    expect(shownQuestion()).toBe('Keep it as a web app?');
    expect(stage.classList.contains('plan-deck__stage--stacked')).toBe(false);
    buttonNamed('Lock it in').click();
    await settle();
    expect(document.querySelector('.plan-deck__card--end')).not.toBeNull();
    expect(stage.classList.contains('plan-deck__stage--stacked')).toBe(false);
  });
});

describe('while a card flies off', () => {
  it('an update waits for the flight: the leaving card stays put, and the new card joins after it', async () => {
    const { deck } = mount([DATA, WEB]);
    buttonNamed('Lock it in').click();
    await settle();
    const leaving = q('.plan-deck__card');
    // A stream event mid-flight brings the answered card and a new one.
    deck.update([{ ...DATA, status: 'answered', answer: { kind: 'option', optionId: 'shared' }, answeredBy: 'owner' }, WEB, NEVER], false);
    expect(cards()).toBe(1);
    expect(q('.plan-deck__card')).toBe(leaving);
    expect(q('.plan-deck__stamp').textContent).toBe('Agreed');
    await vi.advanceTimersByTimeAsync(DECK_STAMP_MS + DECK_FLY_MS);
    expect(shownQuestion()).toBe('Keep it as a web app?');
    expect(q('.plan-deck__title').textContent).toBe('Pantry Pal · Margo has 2 questions for you');
  });

  it('keys do nothing to the next card until it is up', async () => {
    const { onAnswer } = mount([DATA, WEB]);
    buttonNamed('Lock it in').click();
    await settle();
    // The focus is on Close, the one control left outside the flying card.
    const close = buttonNamed('Close');
    close.focus();
    for (const key of ['2', 'c', 'm']) expect(press(key, close).defaultPrevented).toBe(false);
    await vi.advanceTimersByTimeAsync(DECK_STAMP_MS + DECK_FLY_MS);
    expect(shownQuestion()).toBe('Keep it as a web app?');
    expect(selectedTile()).toBe('keep');
    expect(q('.plan-deck__talk').hidden).toBe(true);
    expect(onAnswer).toHaveBeenCalledTimes(1);
  });
});

describe('an input method', () => {
  it('the Enter or Escape that ends a composition is the input method\'s: nothing is locked in', () => {
    const { onAnswer } = mount([WEB]);
    press('2');
    const words = q<HTMLInputElement>('[data-deck-field="words"]');
    type(words, 'かな');
    expect(press('Enter', words, { isComposing: true }).defaultPrevented).toBe(false);
    // Safari: the confirming key is keyCode 229 with isComposing false.
    expect(press('Enter', words, { keyCode: 229 }).defaultPrevented).toBe(false);
    expect(onAnswer).not.toHaveBeenCalled();
    press('Enter', words);
    expect(onAnswer).toHaveBeenCalledWith(WEB, { kind: 'change', text: 'かな' }, null);
  });
});

describe('a closed deck keeps what was typed', () => {
  it('hands its drafts to the page, and a new deck starts from them', () => {
    const first = mount([DATA, WEB]);
    press('c');
    type(q<HTMLTextAreaElement>('.plan-deck__box'), 'only if it stays cheap');
    press('2', q('.plan-deck__card'));
    const drafts = first.deck.drafts();
    first.deck.destroy();
    const root = document.createElement('div');
    document.body.append(root);
    mountPlanDeck(root, { planName: 'Pantry Pal', questions: [DATA, WEB], drafts, hasFlow: false, onShowFlow: () => undefined, onAnswer: () => Promise.resolve(), onPark: () => Promise.resolve(), onAsk: () => Promise.resolve(), onClose: () => undefined });
    expect(q<HTMLTextAreaElement>('.plan-deck__box').value).toBe('only if it stays cheap');
    expect(q('.plan-deck__talk').hidden).toBe(false);
    expect(selectedTile()).toBe('local');
  });
});

describe('card kinds', () => {
  it('a keep card keeps by default; Change it takes the owner\'s words and Enter sends them', async () => {
    const { onAnswer } = mount([WEB, NEVER]);
    expect(q('.plan-deck__says').textContent).toBe('Margo assumed: A web app');
    expect(selectedTile()).toBe('keep');
    expect(q('.plan-deck__words').hidden).toBe(true);
    q<HTMLButtonElement>('[data-choice="change"]').click();
    const words = q<HTMLInputElement>('.plan-deck__words input');
    expect(q('.plan-deck__words').hidden).toBe(false);
    expect(document.activeElement).toBe(words);
    press('Enter', words);
    expect(onAnswer).not.toHaveBeenCalled();
    expect(q('.plan-deck__notice').textContent).toBe("Say what to change it to, or keep Margo's.");
    type(words, 'a real iPhone app');
    expect(q('.plan-deck__notice').hidden).toBe(true);
    press('Enter', words);
    expect(onAnswer).toHaveBeenCalledWith(WEB, { kind: 'change', text: 'a real iPhone app' }, null);
    await settle();
    expect(q('.plan-deck__stamp').textContent).toBe('Changed');
    await vi.advanceTimersByTimeAsync(DECK_STAMP_MS + DECK_FLY_MS);
    // The next card takes the focus, not its own answer field.
    expect(shownQuestion()).toBe('Is there anything this must never do?');
    expect(document.activeElement).toBe(q('.plan-deck__card'));
  });

  it('an open card takes the owner\'s own words, and its box only asks', async () => {
    const { onAnswer } = mount([NEVER]);
    expect(document.querySelectorAll('.plan-deck__tile').length).toBe(0);
    buttonNamed('Lock it in').click();
    expect(onAnswer).not.toHaveBeenCalled();
    expect(q('.plan-deck__notice').textContent).toBe('Write your answer first, or leave it to Margo.');
    expect(q('.plan-deck__toggle').textContent).toBe('💬 Ask Margo');
    type(q<HTMLTextAreaElement>('.plan-deck__words textarea'), 'never share our list');
    buttonNamed('Lock it in').click();
    expect(onAnswer).toHaveBeenCalledWith(NEVER, { kind: 'text', text: 'never share our list' }, null);
    await settle();
    expect(q('.plan-deck__stamp').textContent).toBe('Noted');
  });

  it('with pictures the picture is the choice: one tile an option, its picture inside, See larger beside', async () => {
    const card: PlanCardJson = {
      ...OPTIONS_CARD,
      options: [
        { id: 'shared', label: 'A shared account', consequence: 'Both phones always agree.', pictures: ['one-list@1'] },
        { id: 'local', label: 'On each phone', consequence: 'No server.', pictures: ['two-lists@2'] },
        { id: 'paper', label: 'On the fridge', consequence: 'No phone at all.' },
      ],
    };
    const larger: string[] = [];
    const tile: NonNullable<PlanDeckOptions['tile']> = (place, refs, label) => {
      const picture = document.createElement('span');
      picture.className = 'plan-fig plan-fig--tile';
      picture.dataset['place'] = place;
      picture.append(Object.assign(document.createElement('img'), { alt: refs.join(',') }));
      const words = Object.assign(document.createElement('span'), { id: `${place}-desc`, hidden: true, textContent: `${refs[0]}: what it shows.` });
      picture.append(words);
      const button = Object.assign(document.createElement('button'), { type: 'button', textContent: 'See larger · 1 picture' });
      button.setAttribute('aria-label', `See larger: ${label}, 1 picture`);
      button.addEventListener('click', () => larger.push(label));
      return { picture, larger: button, describedBy: words.id };
    };
    const { onAnswer } = mount([question('where', 1, card)], { tile });
    const group = q('.plan-deck__tiles');
    expect([group.className, group.dataset['count'], group.getAttribute('role')]).toEqual(['plan-deck__tiles plan-deck__tiles--pictures', '3', 'radiogroup']);
    const holders = [...document.querySelectorAll<HTMLElement>('.plan-deck__ptile')];
    expect(holders.map((holder) => holder.dataset['choice'])).toEqual(['shared', 'local', 'paper']);
    // The picture inside the option's own button, described by its words;
    // See larger beside it, never inside a button.
    const local = q<HTMLButtonElement>('.plan-deck__tile[data-choice="local"]');
    expect(local.querySelector('.plan-fig--tile')?.getAttribute('data-place')).toBe('option:where:local');
    expect(document.getElementById(local.getAttribute('aria-describedby')!)?.textContent).toBe('two-lists@2: what it shows.');
    expect([...document.querySelectorAll('button button')]).toEqual([]);
    expect(holders.map((holder) => holder.querySelector(':scope > button[aria-label^="See larger"]')?.getAttribute('aria-label') ?? null))
      .toEqual(['See larger: A shared account, 1 picture', 'See larger: On each phone, 1 picture', null]);
    // An option without a picture is the same tile without one.
    expect(q('.plan-deck__tile[data-choice="paper"]').querySelector('.plan-fig')).toBeNull();
    // Margo's pick is picked; a tap on another's picture picks it; See larger picks nothing.
    expect(selectedTile()).toBe('shared');
    local.querySelector('img')!.click();
    expect(selectedTile()).toBe('local');
    holders[0]!.querySelector<HTMLButtonElement>(':scope > button[aria-label^="See larger"]')!.click();
    expect([selectedTile(), larger]).toEqual(['local', ['A shared account']]);
    press('3');
    expect(selectedTile()).toBe('paper');
    buttonNamed('Lock it in').click();
    expect(onAnswer).toHaveBeenCalledWith(expect.objectContaining({ key: 'where' }), { kind: 'option', optionId: 'paper' }, null);
  });

  it('shows no option\'s picture without a way to show one', () => {
    const card: PlanCardJson = { ...OPTIONS_CARD, options: OPTIONS_CARD.options.map((option) => ({ ...option, pictures: ['one-list@1'] })) };
    mount([question('where', 1, card)]);
    expect(q('.plan-deck__tiles').className).toBe('plan-deck__tiles');
    expect(document.querySelectorAll('.plan-deck__ptile, .plan-fig').length).toBe(0);
  });
});

describe('one box: a note with the answer, or a question first', () => {
  it('words in the box go along with the answer as its note', () => {
    const { onAnswer } = mount([DATA]);
    q('.plan-deck__toggle').click();
    type(q<HTMLTextAreaElement>('.plan-deck__box'), '  under €5 a month  ');
    buttonNamed('Lock it in').click();
    expect(onAnswer).toHaveBeenCalledWith(DATA, { kind: 'option', optionId: 'shared' }, 'under €5 a month');
  });

  it('"Ask Margo first" sends them as a question about this card and answers nothing', async () => {
    const { onAnswer, onAsk } = mount([DATA, WEB]);
    q('.plan-deck__toggle').click();
    const box = q<HTMLTextAreaElement>('.plan-deck__box');
    type(box, 'what does the server cost?');
    expect(q('.plan-deck__toggle').textContent).toBe('💬 Hide the box');
    buttonNamed('Ask Margo first').click();
    expect(onAsk).toHaveBeenCalledWith(DATA, 'what does the server cost?');
    await settle();
    expect(onAnswer).not.toHaveBeenCalled();
    expect(shownQuestion()).toBe('Where does the list live?');
    expect(box.value).toBe('');
    expect(q('.plan-deck__notice').textContent).toBe('You asked Margo: “what does the server cost?” She answers in the conversation; this card stays open.');
    buttonNamed('Lock it in').click();
    expect(onAnswer).toHaveBeenCalledWith(DATA, { kind: 'option', optionId: 'shared' }, null);
  });

  it('a question that does not get through keeps the words in the box', async () => {
    const { onAsk } = mount([DATA]);
    onAsk.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    q('.plan-deck__toggle').click();
    type(q<HTMLTextAreaElement>('.plan-deck__box'), 'what does it cost?');
    buttonNamed('Ask Margo first').click();
    await settle();
    expect(q<HTMLTextAreaElement>('.plan-deck__box').value).toBe('what does it cost?');
    expect(q('.plan-deck__notice').textContent).toBe('That did not reach Gru Command, so your question did not reach Margo. Check the connection and try again.');
  });
});

describe('Park it', () => {
  it('stamps the card, drops it to the back, and it comes round again after the rest', async () => {
    const { onPark } = mount([DATA, WEB]);
    buttonNamed('Park it').click();
    expect(onPark).toHaveBeenCalledWith(DATA);
    await settle();
    expect(q('.plan-deck__stamp').textContent).toBe('Parked');
    await vi.advanceTimersByTimeAsync(DECK_STAMP_MS);
    expect(q('.plan-deck__card').classList.contains('plan-deck__card--fly-down')).toBe(true);
    await vi.advanceTimersByTimeAsync(DECK_FLY_MS);
    expect(shownQuestion()).toBe('Keep it as a web app?');
    expect(q('.plan-deck__head .lbl').textContent).toBe('Question 1 of 2');
    buttonNamed('Lock it in').click();
    await flyOff();
    expect(shownQuestion()).toBe('Where does the list live?');
  });
});

describe('a refused handler', () => {
  it('question_changed leaves the card with a line, and the next update shows the new wording', async () => {
    const { deck, onAnswer } = mount([DATA, WEB]);
    onAnswer.mockRejectedValueOnce(Object.assign(new Error('moved on'), { code: 'question_changed' }));
    buttonNamed('Lock it in').click();
    await settle();
    expect(shownQuestion()).toBe('Where does the list live?');
    expect(document.querySelector('.plan-deck__stamp')).toBeNull();
    expect(q('.plan-deck__notice').textContent).toBe('Margo reworded this card while you were on it, so your answer was not saved. The new wording shows here as soon as it arrives.');
    expect(q('.plan-deck__notice').classList.contains('plan-deck__notice--refused')).toBe(true);
    const reworded = { ...DATA, cardRevision: 2, card: { ...OPTIONS_CARD, question: 'Where should the list live?' } };
    deck.update([reworded, WEB], false);
    expect(shownQuestion()).toBe('Where should the list live?');
    expect(q('.plan-deck__notice').textContent).toBe('Margo reworded this card while you were on it, so your answer was not saved. This is the new wording: answer it again.');
    buttonNamed('Lock it in').click();
    expect(onAnswer).toHaveBeenLastCalledWith(reworded, { kind: 'option', optionId: 'shared' }, null);
  });

  it.each([
    ['question_withdrawn', 'Margo took this card back, so your answer was not saved. There is nothing to answer here now.'],
    ['plan_archived', 'This plan is archived and takes no more changes, so your answer was not saved.'],
    [null, 'That did not reach Gru Command, so your answer was not saved. Check the connection and try again.'],
  ])('%s leaves the card in place with a plain line', async (code, line) => {
    const { onAnswer } = mount([DATA, WEB]);
    onAnswer.mockRejectedValueOnce(code === null ? new TypeError('Failed to fetch') : Object.assign(new Error('refused'), { code }));
    buttonNamed('Lock it in').click();
    await settle();
    expect(shownQuestion()).toBe('Where does the list live?');
    expect(q('.plan-deck__notice').textContent).toBe(line);
    expect(q('.plan-deck__live').textContent).toBe(line);
    expect(q('.plan-deck__card').getAttribute('aria-busy')).toBe('false');
  });
});

describe('update', () => {
  it('merges a new card without moving the owner or losing the unsent note', () => {
    const { deck } = mount([WEB]);
    q('.plan-deck__toggle').click();
    const box = q<HTMLTextAreaElement>('.plan-deck__box');
    type(box, 'half a tho');
    box.focus();
    deck.update([WEB, DATA], false);
    expect(shownQuestion()).toBe('Keep it as a web app?');
    expect(q<HTMLTextAreaElement>('.plan-deck__box').value).toBe('half a tho');
    expect(document.activeElement).toBe(q('.plan-deck__box'));
    expect(q('.plan-deck__title').textContent).toBe('Pantry Pal · Margo has 2 questions for you');
  });

  it('a reworded card on screen is drawn again, keeping the note and the focus in the box', () => {
    const { deck } = mount([DATA]);
    q('.plan-deck__toggle').click();
    type(q<HTMLTextAreaElement>('.plan-deck__box'), 'cheap please');
    q<HTMLTextAreaElement>('.plan-deck__box').focus();
    deck.update([{ ...DATA, cardRevision: 2, card: { ...OPTIONS_CARD, question: 'Where should the list live?' } }], false);
    expect(shownQuestion()).toBe('Where should the list live?');
    expect(q<HTMLTextAreaElement>('.plan-deck__box').value).toBe('cheap please');
    expect(document.activeElement).toBe(q('.plan-deck__box'));
    expect(q('.plan-deck__notice').textContent).toBe('Margo changed this card. Read it again before you answer.');
  });

  it('a card taken back while on screen says so and waits for Next card', () => {
    const { deck } = mount([DATA, WEB]);
    deck.update([{ ...DATA, status: 'withdrawn' }, WEB], false);
    expect(shownQuestion()).toBe('Where does the list live?');
    expect(q('.plan-deck__gone').textContent).toBe('Margo took this card back, so there is nothing to answer here.');
    expect(document.querySelectorAll('.plan-deck__tile').length).toBe(0);
    buttonNamed('Next card').click();
    expect(shownQuestion()).toBe('Keep it as a web app?');
  });

  it('does not take the focus from outside the deck', () => {
    const { deck } = mount([DATA]);
    const elsewhere = document.createElement('input');
    document.body.append(elsewhere);
    elsewhere.focus();
    deck.update([{ ...DATA, cardRevision: 2 }], false);
    expect(document.activeElement).toBe(elsewhere);
  });
});

describe('the end screen', () => {
  async function answerAll(): Promise<Mounted> {
    const mounted = mount([DATA, WEB]);
    q('.plan-deck__toggle').click();
    type(q<HTMLTextAreaElement>('.plan-deck__box'), 'cheap please');
    buttonNamed('Lock it in').click();
    await flyOff();
    buttonNamed('Lock it in').click();
    await flyOff();
    return mounted;
  }

  it('lists every answer of the sitting, with notes and Change, and Done closes', async () => {
    const { onClose } = await answerAll();
    expect(q('.plan-deck__card').classList.contains('plan-deck__card--end')).toBe(true);
    expect(q('.plan-deck__card .lbl').textContent).toBe('Deck cleared');
    expect(shownQuestion()).toMatch(/^2 answers( in \d+ seconds?)?$/u);
    const rows = [...document.querySelectorAll('.plan-deck__sum-row')].map((row) => row.querySelector('.plan-deck__sum-words')?.textContent);
    expect(rows).toEqual([
      'Where does the list live?A shared accountYour note: cheap please',
      'Keep it as a web app?A web app · kept',
    ]);
    expect(document.querySelectorAll('.plan-deck__sum-row button').length).toBe(2);
    expect(q('.plan-deck__title').textContent).toBe('Pantry Pal · no questions waiting');
    expect(document.querySelector('.plan-deck__burst')).not.toBeNull();
    buttonNamed('Done').click();
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('Change reopens the card as answered, at its current revision, and comes back to the list', async () => {
    const { onAnswer } = await answerAll();
    const change = [...document.querySelectorAll<HTMLButtonElement>('.plan-deck__sum-row button')][1]!;
    expect(change.getAttribute('aria-label')).toBe('Change your answer to: Keep it as a web app?');
    change.click();
    expect(q('.plan-deck__head .lbl').textContent).toBe('Question 2 of 2 · Changing your answer');
    expect(selectedTile()).toBe('keep');
    expect(document.querySelector('.plan-deck .plan-deck__acts')?.textContent).not.toContain('Park it');
    press('2');
    type(q<HTMLInputElement>('.plan-deck__words input'), 'a phone app');
    buttonNamed('Lock it in').click();
    expect(onAnswer).toHaveBeenLastCalledWith(WEB, { kind: 'change', text: 'a phone app' }, null);
    await flyOff();
    const rows = [...document.querySelectorAll('.plan-deck__sum-answer')].map((row) => row.textContent);
    expect(rows).toEqual(['A shared account', 'Change to: a phone app']);
  });

  it('"Keep my answer" goes back to the list unchanged', async () => {
    const { onAnswer } = await answerAll();
    document.querySelector<HTMLButtonElement>('.plan-deck__sum-row button')!.click();
    buttonNamed('Keep my answer').click();
    expect(q('.plan-deck__card').classList.contains('plan-deck__card--end')).toBe(true);
    expect(onAnswer).toHaveBeenCalledTimes(2);
  });

  it('leads to the flow diagram while the page draws one: "See how Pantry Pal works" closes onto it', () => {
    const onShowFlow = vi.fn();
    const { deck, onClose } = mount([], { onShowFlow });
    const show = q<HTMLButtonElement>('.plan-deck__show-flow');
    expect(show.hidden).toBe(true);
    // A first flow drawn while the deck is up.
    deck.update([], true);
    expect(show.hidden).toBe(false);
    expect(show.textContent).toBe('See how Pantry Pal works →');
    expect(show.querySelector('[aria-hidden="true"]')?.textContent).toBe('→');
    show.click();
    expect(onShowFlow).toHaveBeenCalledTimes(1);
    expect(onClose).not.toHaveBeenCalled();
    deck.update([], false);
    expect(show.hidden).toBe(true);
  });

  it('remembers a flow drawn while a card waits: the end screen built after it leads to the diagram', async () => {
    const onShowFlow = vi.fn();
    const { deck } = mount([WEB], { onShowFlow });
    expect(document.querySelector('.plan-deck__show-flow')).toBeNull();
    deck.update([WEB], true);
    buttonNamed('Lock it in').click();
    await flyOff();
    const show = q<HTMLButtonElement>('.plan-deck__show-flow');
    expect(show.hidden).toBe(false);
    show.click();
    expect(onShowFlow).toHaveBeenCalledTimes(1);
  });

  it('opened at a card already answered (a step\'s Change my answer), it opens to change it; Keep my answer goes on to the cards that wait', async () => {
    const answered = { ...DATA, status: 'answered' as const, answer: { kind: 'option' as const, optionId: 'local' }, answeredBy: 'owner' as const, note: 'no server' };
    const { onAnswer } = mount([answered, WEB], { startAt: 'data-storage' });
    expect(q('.plan-deck__head .lbl').textContent).toBe('Question 1 of 2 · Changing your answer');
    expect(shownQuestion()).toBe('Where does the list live?');
    expect(selectedTile()).toBe('local');
    expect(q<HTMLTextAreaElement>('.plan-deck__box').value).toBe('no server');
    expect(document.querySelector('.plan-deck__gone')).toBeNull();
    buttonNamed('Keep my answer').click();
    expect(shownQuestion()).toBe('Keep it as a web app?');
    expect(onAnswer).not.toHaveBeenCalled();
  });

  it('opened at a card already answered, Lock it in changes the answer', async () => {
    const answered = { ...DATA, status: 'answered' as const, answer: { kind: 'option' as const, optionId: 'local' }, answeredBy: 'owner' as const };
    const { onAnswer } = mount([answered], { startAt: 'data-storage' });
    press('1');
    buttonNamed('Lock it in').click();
    expect(onAnswer).toHaveBeenCalledWith(answered, { kind: 'option', optionId: 'shared' }, null);
    await flyOff();
    expect([...document.querySelectorAll('.plan-deck__sum-answer')].map((row) => row.textContent)).toEqual(['A shared account']);
  });

  it('an empty deck says nothing is waiting', () => {
    mount([]);
    expect(q('.plan-deck__card .lbl').textContent).toBe('Nothing waiting');
    expect(shownQuestion()).toBe('No questions from Margo right now');
  });
});

describe('mount and destroy', () => {
  it('destroy takes the deck away and a flight in progress ends quietly', async () => {
    const { deck, root, onAnswer } = mount([DATA, WEB]);
    buttonNamed('Lock it in').click();
    await settle();
    deck.destroy();
    expect(root.children.length).toBe(0);
    await vi.advanceTimersByTimeAsync(DECK_STAMP_MS + DECK_FLY_MS);
    deck.update([WEB], false);
    expect(root.children.length).toBe(0);
    expect(onAnswer).toHaveBeenCalledTimes(1);
  });

  it('refuses a second deck in the same element', () => {
    const { root } = mount([DATA]);
    expect(() => mountPlanDeck(root, {
      planName: 'Pantry Pal', questions: [], hasFlow: false, onShowFlow: () => undefined, onAnswer: () => Promise.resolve(), onPark: () => Promise.resolve(),
      onAsk: () => Promise.resolve(), onClose: () => undefined,
    })).toThrow('already holds a question deck');
  });

  it('carries whether the page draws the flow diagram, from its opening and with every read', () => {
    const root = document.createElement('div');
    document.body.append(root);
    const deck = mountPlanDeck(root, {
      planName: 'Pantry Pal', questions: [DATA], hasFlow: false, onShowFlow: () => undefined,
      onAnswer: () => Promise.resolve(), onPark: () => Promise.resolve(), onAsk: () => Promise.resolve(), onClose: () => undefined,
    });
    expect(q('.plan-deck').dataset['flow']).toBe('false');
    deck.update([DATA], true);
    expect(q('.plan-deck').dataset['flow']).toBe('true');
  });

  it('Close calls the page', () => {
    const { onClose } = mount([DATA]);
    buttonNamed('Close').click();
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});


const CONFLICT_CARD: PlanCardJson = {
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

describe('a conflict card on screen', () => {
  it('folds the report\'s proof under the options, never in the question or choices', () => {
    const withProof: PlanCardJson = {
      ...CONFLICT_CARD,
      conflict: { ...CONFLICT_CARD.conflict!, proof: { by: 'minion' as const, title: 'Quick add', text: 'package.json:14: qr-only-reader' } },
    };
    mount([question('conflict-proof', 1, withProof)]);
    const details = q<HTMLDetailsElement>('.plan-deck__proof');
    expect(details.open).toBe(false);
    expect(details.querySelector('summary')?.textContent).toBe("From Quick add's minion");
    expect(details.querySelector('.plan-deck__proof-text')?.textContent).toBe('package.json:14: qr-only-reader');
    expect(q('.plan-deck__question').textContent).not.toContain('qr-only-reader');
    expect([...document.querySelectorAll('.plan-deck__tile')].map((tile) => tile.textContent ?? '').join(' ')).not.toContain('qr-only-reader');
  });

  it('keeps Leave last, ignores M on a fallback card, describes its facts and keeps Tab inside the deck', () => {
    const { onAnswer } = mount([question('conflict-requirement-r3-abc', 1, CONFLICT_CARD)]);
    const tiles = [...document.querySelectorAll<HTMLElement>('.plan-deck__tile')];
    expect(tiles.map((tile) => tile.dataset['choice'])).toEqual(['change', 'leave']);
    expect(tiles.at(-1)?.getAttribute('aria-checked')).toBe('true');
    // Fallback: no pick, so M does nothing and the keys line does not offer it.
    expect(q('.plan-deck__keys').textContent).not.toContain('M leaves it to Margo');
    press('m');
    expect(onAnswer).not.toHaveBeenCalled();
    // The facts are part of the card's description, not only its context.
    const card = q('.plan-deck__card');
    const described = (card.getAttribute('aria-describedby') ?? '').split(' ').map((id) => document.getElementById(id)?.textContent ?? '').join(' | ');
    expect(described).toContain('What is so: The barcode library reads QR codes only.');
    expect(described).toContain('The plan says: R3: Adding something takes one scan or a few typed letters.');
    expect(described).toContain('If nothing changes: Quick add stays stopped at this point.');
    expect(described).toContain('Margo recommends: Scanning cannot be built with this library.');
    // The talk box grows under the actions, not above them.
    expect((card.querySelector('.plan-deck__acts')!.compareDocumentPosition(card.querySelector('.plan-deck__talk')!) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0).toBe(true);
    q('.plan-deck__toggle').click();
    expect((card.querySelector('.plan-deck__acts')!.compareDocumentPosition(card.querySelector('.plan-deck__talk')!) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0).toBe(true);
    // Tab past the last control wraps to the first inside the deck, never body.
    const focusable = [...q('.plan-deck').querySelectorAll<HTMLElement>('button, [href], input, select, textarea')]
      .filter((node) => !node.hidden && node.closest('[hidden]') === null && !node.hasAttribute('disabled'));
    const last = focusable.at(-1)!;
    const first = focusable[0]!;
    last.focus();
    press('Tab', last);
    expect(document.activeElement).toBe(first);
    first.focus();
    press('Tab', first, { shiftKey: true });
    expect(document.activeElement).toBe(last);
  });

  it('shows what is so and what the plan says, links the part in its place, and answers in the owner\'s words', async () => {
    let clicked = 0;
    const mounted = mount([question('conflict-requirement-r3-abc', 1, CONFLICT_CARD)], {
      partLinks: () => [{ label: 'See R3 on the Blueprint', open: () => { clicked += 1; } }],
    });
    expect(q('.plan-deck__says').textContent).toContain('The barcode library reads QR codes only.');
    expect(q('.plan-deck__plan-says').textContent).toContain('R3: Adding something takes one scan or a few typed letters.');
    buttonNamed('See R3 on the Blueprint').click();
    expect(clicked).toBe(1);
    // No Margo pick yet: no "Your call, Margo".
    expect([...document.querySelectorAll('.plan-deck button')].some((node) => node.textContent?.includes('Your call'))).toBe(false);
    // The owner's own change: pick the change tile, type, lock it in.
    [...document.querySelectorAll<HTMLButtonElement>('.plan-deck__tile')].find((node) => node.textContent?.includes('Change the plan'))!.click();
    type(q<HTMLTextAreaElement>('.plan-deck__words .plan-deck__field'), 'Type it instead; scanning can wait.');
    buttonNamed('Lock it in').click();
    await expect.poll(() => mounted.onAnswer.mock.calls.length).toBe(1);
    expect(mounted.onAnswer.mock.calls[0]![1]).toEqual({ kind: 'change', text: 'Type it instead; scanning can wait.' });
  });
});

describe('moving between the questions (#820)', () => {
  const boardCard = (text: string): PlanCardJson => ({ ...OPTIONS_CARD, question: text, board: { releases: [] } });
  const LAYOUT = question('layout', 1, boardCard('Which layout should the list use?'));
  const COLOR = question('color', 2, boardCard('Which color?'));
  const dots = (): HTMLButtonElement[] => [...document.querySelectorAll<HTMLButtonElement>('.plan-deck__dot')];
  const names = (): (string | null)[] => dots().map((dot) => dot.getAttribute('aria-label'));
  const current = (): number[] => dots().flatMap((dot, index) => (dot.getAttribute('aria-current') === 'step' ? [index] : []));
  const step = (name: 'Previous' | 'Next'): HTMLButtonElement => q<HTMLButtonElement>(`.plan-deck__step[aria-label="${name} question"]`);
  const place = (): string | null => q('.plan-deck__head .lbl').textContent;

  it('names each dot with its question and state, marks the shown one, and a press shows its card with the focus on it', async () => {
    const { onAnswer, onPark } = mount([DATA, WEB, NEVER]);
    expect(q('.plan-deck__nav').closest('[aria-hidden]')).toBeNull();
    expect(dots().every((dot) => dot instanceof HTMLButtonElement && dot.type === 'button')).toBe(true);
    expect(names()).toEqual([
      'Question 1 of 3: Where does the list live? Waiting.',
      'Question 2 of 3: Keep it as a web app? Waiting.',
      'Question 3 of 3: Is there anything this must never do? Waiting.',
    ]);
    expect(current()).toEqual([0]);
    q('.plan-deck__toggle').click();
    type(q<HTMLTextAreaElement>('.plan-deck__box'), 'half a tho');
    dots()[2]!.click();
    expect([shownQuestion(), place(), current()]).toEqual(['Is there anything this must never do?', 'Question 3 of 3', [2]]);
    expect(document.activeElement).toBe(q('.plan-deck__card'));
    dots()[0]!.click();
    expect(q<HTMLTextAreaElement>('.plan-deck__box').value).toBe('half a tho');
    expect([onAnswer.mock.calls.length, onPark.mock.calls.length]).toEqual([0, 0]);
    buttonNamed('Park it').click();
    await flyOff();
    expect(names()[2]).toBe('Question 3 of 3: Where does the list live? Parked.');
    expect(dots()[2]!.classList.contains('plan-deck__dot--parked')).toBe(true);
  });

  it('says "Question 3 of 3" when opened at the third card', () => {
    mount([DATA, WEB, NEVER], { startAt: 'never' });
    expect([place(), current()]).toEqual(['Question 3 of 3', [2]]);
  });

  it('does not move while a card is being sent or flies off', async () => {
    const { onAnswer } = mount([DATA, WEB, NEVER]);
    let resolve: () => void = () => undefined;
    onAnswer.mockImplementationOnce(() => new Promise<void>((done) => { resolve = done; }));
    buttonNamed('Lock it in').click();
    expect([...dots(), step('Next')].map((node) => node.getAttribute('aria-disabled'))).toEqual(['true', 'true', 'true', 'true']);
    dots()[2]!.click();
    step('Next').click();
    expect(shownQuestion()).toBe('Where does the list live?');
    resolve();
    await settle();
    dots()[2]!.click();
    expect(shownQuestion()).toBe('Where does the list live?');
    expect(dots()[2]!.getAttribute('aria-disabled')).toBe('true');
    await vi.advanceTimersByTimeAsync(DECK_STAMP_MS + DECK_FLY_MS);
    expect(shownQuestion()).toBe('Keep it as a web app?');
    expect(dots()[2]!.getAttribute('aria-disabled')).toBe('false');
    dots()[2]!.click();
    expect(shownQuestion()).toBe('Is there anything this must never do?');
  });

  it('Previous and Next move between decision boards, stop at the ends, and wait while a board is sent', () => {
    const board = vi.fn((root: HTMLElement) => { root.textContent = 'the board'; });
    const { deck, onPark } = mount([LAYOUT, COLOR], { board });
    expect([step('Previous').disabled, step('Next').disabled]).toEqual([true, false]);
    step('Next').click();
    expect([shownQuestion(), place()]).toEqual(['Which color?', 'Question 2 of 2']);
    expect(document.activeElement).toBe(q('.plan-deck__card'));
    expect([step('Previous').disabled, step('Next').disabled]).toEqual([false, true]);
    deck.sending(true);
    step('Previous').click();
    buttonNamed('Park it').click();
    expect([shownQuestion(), onPark.mock.calls.length]).toEqual(['Which color?', 0]);
    deck.sending(false);
    step('Previous').click();
    expect(shownQuestion()).toBe('Which layout should the list use?');
  });

  it('an answered dot is ticked and opens the answer to change; Keep my answer comes back', async () => {
    const { onAnswer } = mount([DATA, WEB, NEVER]);
    press('2');
    buttonNamed('Lock it in').click();
    await flyOff();
    expect(names()[0]).toBe('Question 1 of 3: Where does the list live? Answered.');
    expect(dots()[0]!.textContent).toBe('✓');
    dots()[0]!.click();
    expect([place(), selectedTile(), current()]).toEqual(['Question 1 of 3 · Changing your answer', 'local', [0]]);
    buttonNamed('Keep my answer').click();
    expect(shownQuestion()).toBe('Keep it as a web app?');
    expect(onAnswer).toHaveBeenCalledTimes(1);
  });

  it('an approved board says what was chosen, and its dot opens it to read only', () => {
    const board = vi.fn();
    const { deck } = mount([LAYOUT, COLOR], { board });
    const approved: PlanQuestionJson = { ...LAYOUT, status: 'answered', answer: { kind: 'option', optionId: 'local' }, answeredBy: 'owner' };
    deck.update([approved, COLOR], false);
    expect(q('.plan-deck__gone').textContent).toBe('You chose: On each phone.');
    buttonNamed('Next card').click();
    expect(shownQuestion()).toBe('Which color?');
    dots()[0]!.click();
    expect(place()).toBe('Question 1 of 2 · Answered');
    expect(board).toHaveBeenLastCalledWith(expect.any(HTMLElement), approved);
    expect([...document.querySelectorAll('.plan-deck__acts button')].map((node) => node.textContent)).toEqual(['Next card']);
    buttonNamed('Next card').click();
    expect(shownQuestion()).toBe('Which color?');
  });

  it('keeps the focus on a dot while the page reads the cards again, and draws no controls for one question', () => {
    const { deck } = mount([DATA, WEB]);
    dots()[1]!.focus();
    const focused = document.activeElement;
    deck.update([DATA, WEB, NEVER], false);
    expect(document.activeElement).toBe(focused);
    expect(names()[1]).toBe('Question 2 of 3: Keep it as a web app? Waiting.');
    // The shown card is drawn again, reworded: the dot still has the focus.
    deck.update([{ ...DATA, cardRevision: 2 }, WEB, NEVER], false);
    expect(document.activeElement).toBe(focused);
    // Its own question went: the focus stays in the deck, on the card.
    deck.update([DATA, { ...WEB, status: 'withdrawn' }], false);
    expect(document.activeElement).toBe(q('.plan-deck__card'));
    expect(q('.plan-deck__nav').hidden).toBe(true);
  });

  it('stays put until every send of a board has settled: an approval and a question at once', () => {
    const { deck } = mount([LAYOUT, COLOR], { board: vi.fn() });
    deck.sending(true);
    deck.sending(true);
    deck.sending(false);
    dots()[1]!.click();
    expect([shownQuestion(), dots()[1]!.getAttribute('aria-disabled')]).toEqual(['Which layout should the list use?', 'true']);
    deck.sending(false);
    dots()[1]!.click();
    expect(shownQuestion()).toBe('Which color?');
  });
});

describe('Enter never answers a card by accident (#820)', () => {
  const CONFLICT = question('conflict-r3', 2, {
    ...OPTIONS_CARD, kind: 'conflict', question: 'The plan and the code disagree?',
    options: [{ id: 'server', label: 'Add a server', consequence: 'Costs more.' }, { id: 'leave', label: 'Leave the plan as it is', consequence: 'Nothing changes.' }],
    recommendedOption: null, recommendation: null,
  });
  const click = (node: HTMLElement, detail: number): void => {
    node.focus();
    node.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, detail }));
  };
  const nextStep = (): HTMLButtonElement => q<HTMLButtonElement>('.plan-deck__step[aria-label="Next question"]');
  const keys = (): string | null => q('.plan-deck__keys').textContent;

  beforeEach(() => reduceMotion(true));

  it('a held key answers nothing: on the card, on a button, or in the words field', async () => {
    const { onAnswer } = mount([WEB, NEVER]);
    press('Enter', q('.plan-deck__card'), { repeat: true });
    press('m', q('.plan-deck__card'), { repeat: true });
    // A held Enter on a button would press it again and again.
    expect(press('Enter', buttonNamed('Lock it in'), { repeat: true }).defaultPrevented).toBe(true);
    press('2');
    const words = q<HTMLInputElement>('.plan-deck__words input');
    type(words, 'a phone app');
    press('Enter', words, { repeat: true });
    await settle();
    expect(onAnswer).not.toHaveBeenCalled();
    press('c');
    // Held in a box of several lines it is new lines.
    expect(press('Enter', q('.plan-deck__box'), { repeat: true }).defaultPrevented).toBe(false);
    press('Enter', words);
    expect(onAnswer).toHaveBeenCalledTimes(1);
  });

  it('after a move with the keyboard a second Enter locks nothing and says how; any other key, a press or a control in focus gives Enter back', async () => {
    const { onAnswer } = mount([DATA, CONFLICT, WEB, NEVER]);
    const usual = keys();
    click(nextStep(), 0);
    expect(document.activeElement).toBe(q('.plan-deck__card'));
    expect(keys()).toBe('Keys: choose with a number key, then Enter locks it in · C adds context or asks');
    press('Enter');
    press('Enter');
    press('Shift');
    press('Enter');
    await settle();
    expect(onAnswer).not.toHaveBeenCalled();
    expect(q('.plan-deck__live').textContent).toBe('Not locked in. Choose with a number key, then Enter locks it in.');
    // 1 takes the focus nowhere: the key itself gives Enter back.
    press('1');
    expect(document.activeElement).toBe(q('.plan-deck__card'));
    expect(keys()).toBe('Keys: number keys choose · Enter locks it in · C adds context or asks');
    // A pointer press on the next one.
    click(nextStep(), 0);
    press('Enter');
    expect(onAnswer).not.toHaveBeenCalled();
    q('.plan-deck__card').dispatchEvent(new Event('pointerdown', { bubbles: true }));
    expect(keys()).toBe(usual);
    // Focus on one of its controls.
    click(q('.plan-deck__dot'), 0);
    q('.plan-deck__tile--on').focus();
    press('Enter', q('.plan-deck__tile--on'));
    expect(onAnswer).toHaveBeenCalledWith(DATA, { kind: 'option', optionId: 'shared' }, null);
  });

  it('an open card says the way to its answer; one opened by a mouse click takes Enter as usual', async () => {
    const { onAnswer } = mount([DATA, WEB, NEVER]);
    click(document.querySelectorAll<HTMLElement>('.plan-deck__dot')[2]!, 0);
    expect(keys()).toBe('Keys: Tab to your answer, then Ctrl or Cmd+Enter locks it in · C asks Margo · M leaves it to Margo');
    click(document.querySelectorAll<HTMLElement>('.plan-deck__dot')[1]!, 1);
    press('Enter');
    await settle();
    expect(onAnswer).toHaveBeenCalledWith(WEB, { kind: 'keep' }, null);
  });

  it('Park it, and Enter on a card taken back, do the same', async () => {
    const { deck, onAnswer } = mount([DATA, WEB, NEVER]);
    click(buttonNamed('Park it'), 0);
    await settle();
    press('Enter');
    deck.update([DATA, { ...WEB, status: 'withdrawn' }, NEVER], false);
    // On a card taken back Enter goes on, and the next Enter answers nothing.
    press('Enter');
    expect(shownQuestion()).toBe('Is there anything this must never do?');
    expect(q('.plan-deck__keys').textContent).toContain('Tab to your answer');
    click(document.querySelectorAll<HTMLElement>('.plan-deck__dot')[1]!, 1);
    press('Enter');
    await settle();
    expect(onAnswer).toHaveBeenCalledTimes(1);
  });

  it('Keep my answer pressed with the keyboard: Enter again does not answer the card come back to', async () => {
    const { onAnswer } = mount([DATA, WEB]);
    press('Enter');
    await settle();
    // Opened with the mouse, kept with the keyboard.
    click(q('.plan-deck__dot'), 1);
    click(buttonNamed('Keep my answer'), 0);
    expect(shownQuestion()).toBe('Keep it as a web app?');
    press('Enter');
    await settle();
    expect(onAnswer).toHaveBeenCalledTimes(1);
  });

  it('Change on the end screen pressed with the keyboard: Enter again does not send the answer once more', async () => {
    const { onAnswer } = mount([WEB]);
    press('Enter');
    await settle();
    expect(onAnswer).toHaveBeenCalledTimes(1);
    click(document.querySelector<HTMLElement>('[aria-label^="Change your answer to"]')!, 0);
    expect(shownQuestion()).toBe('Keep it as a web app?');
    press('Enter');
    await settle();
    expect(onAnswer).toHaveBeenCalledTimes(1);
  });
});

describe('Tab from the card itself (#820)', () => {
  const tab = (shiftKey = false): Element | null => {
    press('Tab', document.activeElement!, { shiftKey });
    return document.activeElement;
  };

  it('goes to the card\'s first control, on an open card its answer; Shift+Tab to the last one before the card', async () => {
    const { onAnswer } = mount([DATA, NEVER]);
    const last = [...document.querySelectorAll<HTMLElement>('.plan-deck__dot')].at(-1)!;
    last.focus();
    last.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 0 }));
    expect(document.activeElement).toBe(q('.plan-deck__card'));
    press('Enter');
    expect(q('.plan-deck__live').textContent).toBe('Not locked in. Tab to your answer, then Ctrl or Cmd+Enter locks it in.');
    expect(tab()).toBe(q('.plan-deck__words textarea'));
    // The line is true on the answer too: Enter alone is a new line there.
    expect(q('.plan-deck__keys').textContent).toBe('Keys: Ctrl or Cmd+Enter in your answer locks it in · C asks Margo · M leaves it to Margo');
    type(q<HTMLTextAreaElement>('.plan-deck__words textarea'), 'no ads');
    press('Enter', document.activeElement!, { ctrlKey: true });
    await settle();
    expect(onAnswer).toHaveBeenCalledWith(NEVER, { kind: 'text', text: 'no ads' }, null);
  });

  it('with pictures on an open card Tab goes to them first, and the keys line promises no more than the way', () => {
    const figure = (): HTMLElement => {
      const box = document.createElement('div');
      box.innerHTML = '<button type="button" class="larger">Larger</button>';
      return box;
    };
    mount([DATA, { ...NEVER, card: { ...NEVER.card, pictures: ['shelf@1'] } }], { figure });
    const last = [...document.querySelectorAll<HTMLElement>('.plan-deck__dot')].at(-1)!;
    last.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 0 }));
    expect(q('.plan-deck__keys').textContent).toBe('Keys: Tab to your answer, then Ctrl or Cmd+Enter locks it in · C asks Margo · M leaves it to Margo');
    expect(tab()).toBe(q('.larger'));
    expect(q('.plan-deck__keys').textContent).toContain('Ctrl or Cmd+Enter in your answer locks it in');
  });

  it('leaves Tab to the browser on what it focuses by itself: the proof line, its scrolling text and a clip\'s player', () => {
    const figure = (): HTMLElement => {
      const box = document.createElement('div');
      box.innerHTML = '<video controls></video><button type="button">Larger</button>';
      return box;
    };
    const proof = { by: 'minion' as const, title: 'Quick add', text: 'qr-only-reader' };
    mount([question('conflict-proof', 1, { ...CONFLICT_CARD, pictures: ['walk@1'], conflict: { ...CONFLICT_CARD.conflict!, proof } })], { figure });
    q<HTMLDetailsElement>('.plan-deck__proof').open = true;
    for (const at of ['.plan-deck__proof summary', '.plan-deck__proof-text', '.plan-deck__card video']) {
      const node = q(at);
      node.focus();
      expect(document.activeElement, at).toBe(node);
      expect([press('Tab', node).defaultPrevented, press('Tab', node, { shiftKey: true }).defaultPrevented], at).toEqual([false, false]);
      expect(document.activeElement, at).toBe(node);
    }
  });

  it('Shift+Tab leaves the card for the last dot, and a card with choices starts at the chosen one', () => {
    mount([DATA, NEVER]);
    const dots = [...document.querySelectorAll<HTMLElement>('.plan-deck__dot')];
    q('.plan-deck__card').focus();
    expect(tab(true)).toBe(dots.at(-1));
    q('.plan-deck__card').focus();
    expect(tab()).toBe(q('.plan-deck__tile--on'));
    // Also when it is not the first one.
    press('2');
    q('.plan-deck__card').focus();
    expect(tab()).toBe(q('.plan-deck__tile[data-choice="local"]'));
  });
});
