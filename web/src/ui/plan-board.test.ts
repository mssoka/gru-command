// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { BlueprintDocument, BuildPlan } from '../../../src/plans/blueprint-doc.js';
import type { PlanBuildApproveInput, PlanBuildApprovedJson, PlanBuildJson } from '../lib/plan-client.js';
import type { PlanCardJson, PlanQuestionJson } from '../lib/plan-deck.js';
import { mountPlanBoard, type PlanBoardOptions, type PlanBoardPictures } from './plan-board.js';
import { mountPlanDeck } from './plan-deck.js';

/** A native decision board (#745): recommendation first, compare grid,
 * radio-group keyboard, note + one approval, refusal keeps the note, Ask for
 * another take never answers, phone flip, lazy history. */

const PLAN = 'plan-0123456789ab';

const CARD: PlanCardJson = {
  kind: 'options',
  question: 'How should the pantry look?',
  context: 'The shared list is where you check what you have.',
  tag: 'look',
  options: [
    { id: 'grid', label: 'A grid', consequence: 'Cards two across with bigger pictures.', tradeoffs: 'Fewer items fit on one screen.', pictures: ['look-grid@1'] },
    { id: 'list', label: 'A list', consequence: 'One item a row, running low on top.', tradeoffs: 'Slower to tap than cards.', pictures: ['look-list@1'] },
    { id: 'scan', label: 'Scan first', consequence: 'Opens the camera straight away.', tradeoffs: 'Browsing takes an extra tap.' },
  ],
  recommendedOption: 'list',
  recommendation: 'A list reads quickest in the shop.',
  keep: null,
  board: { releases: ['shared-list', 'barcode-scanning'] },
};

const BUILD: BuildPlan = {
  heists: [
    { key: 'shared-list', title: 'Shared list', goal: 'One list for both.', verify: 'Both see it.', covers: ['R1'], after: [], because: null },
    { key: 'barcode-scanning', title: 'Barcode scanning', goal: 'Scan adds it.', verify: 'A scan adds it.', covers: ['R1'], after: [], because: null },
  ],
};

const DOCUMENT = {
  shape: 'agreed',
  sections: { what: 'A shared list.', who: 'Two people.', done: 'No doubles.', scope: 'The list.', today: null, how: null },
  requirements: [{ id: 'R1', text: 'Both see the same list.' }],
  assumptions: [], ideas: [], flow: null, build: BUILD,
} as unknown as BlueprintDocument;

function question(extra: Partial<PlanQuestionJson> = {}): PlanQuestionJson {
  return {
    planId: PLAN, key: 'board-layout', seq: 1, status: 'open', cardRevision: 1, card: CARD,
    answer: null, note: null, answeredBy: null, askedAt: '2026-12-15T10:00:00.000Z', answeredAt: null, parkedAt: null, ...extra,
  };
}

function build(extra: Partial<PlanBuildJson> = {}): PlanBuildJson {
  return {
    planId: PLAN, revision: 1, shape: 'agreed', sha256: 'a'.repeat(64), repo: 'pantry',
    holds: [{ key: 'board-layout', reason: 'waiting', steps: [], wholePlan: false, heists: ['shared-list', 'barcode-scanning'], board: true }],
    limits: [],
    heists: [
      { key: 'shared-list', title: 'Shared list', handover: 'new', entry: null, base: null, changes: [], moves: [] },
      { key: 'barcode-scanning', title: 'Barcode scanning', handover: 'new', entry: null, base: null, changes: [], moves: [] },
    ],
    dropped: [], blueprintFile: { path: '.gru-command/plans/pantry-pal.md', current: true }, approvals: [], mergedBy: 'owner', notesWaiting: [],
    ...extra,
  };
}

const APPROVED: PlanBuildApprovedJson = {
  approval: { approvalId: 'v1-abc', planId: PLAN, revision: 1, sha256: 'a'.repeat(64), selected: ['shared-list'], moved: [], cancelled: [], blueprintFile: false, repo: 'pantry', after: null, approvedAt: 't' },
  handedOver: [{ key: 'shared-list', title: 'Shared list', entryId: 'entry-1', state: 'ready' }],
  cancelled: [], again: false, words: 'The build plan was approved.',
};

interface Mounted {
  readonly root: HTMLElement;
  readonly options: PlanBoardOptions;
  readonly onApprove: ReturnType<typeof vi.fn<(input: PlanBuildApproveInput) => Promise<PlanBuildApprovedJson>>>;
  readonly onAsk: ReturnType<typeof vi.fn<(text: string) => Promise<void>>>;
  readonly tile: ReturnType<typeof vi.fn<PlanBoardPictures['tile']>>;
  readonly figure: ReturnType<typeof vi.fn<PlanBoardPictures['figure']>>;
}

function mount(extra: Partial<PlanBoardOptions> = {}): Mounted {
  document.body.replaceChildren();
  const root = document.createElement('div');
  document.body.append(root);
  const onApprove = vi.fn<(input: PlanBuildApproveInput) => Promise<PlanBuildApprovedJson>>(async () => APPROVED);
  const onAsk = vi.fn<(text: string) => Promise<void>>(async () => undefined);
  const tile = vi.fn<PlanBoardPictures['tile']>((opts) => {
    const picture = document.createElement('span');
    picture.className = 'stub-picture';
    picture.dataset['place'] = opts.place;
    picture.dataset['refs'] = opts.refs.join(',');
    const larger = document.createElement('button');
    larger.type = 'button';
    larger.textContent = `Larger: ${opts.label ?? ''}`;
    return { picture, larger, describedBy: `desc-${opts.place}` };
  });
  const figure = vi.fn<PlanBoardPictures['figure']>((opts) => {
    const node = document.createElement('div');
    node.className = 'stub-figure';
    node.dataset['place'] = opts.place;
    return node;
  });
  const options: PlanBoardOptions = {
    planId: PLAN, planName: 'Pantry Pal', question: question(), document: DOCUMENT, build: build(), revision: 1, turn: 'idle', archived: false,
    pictures: { figure, tile }, onApprove, onAsk, ...extra,
  };
  mountPlanBoard(root, options);
  return { root, options, onApprove, onAsk, tile, figure };
}

const q = <T extends HTMLElement = HTMLElement>(selector: string): T => {
  const node = document.querySelector<T>(selector);
  if (node === null) throw new Error(`missing ${selector}`);
  return node;
};
const opts = (): HTMLElement[] => [...document.querySelectorAll<HTMLElement>('.plan-board__option')];
const radios = (): HTMLButtonElement[] => [...document.querySelectorAll<HTMLButtonElement>('.plan-board__pick')];
const approveBtn = (): HTMLButtonElement => q<HTMLButtonElement>('.plan-board__approve');

afterEach(() => {
  document.body.replaceChildren();
  vi.restoreAllMocks();
});

describe('native decision board (#745)', () => {
  it('shows the recommendation first, marks the recommended option, and renders consequence, tradeoffs and pictures', () => {
    const { tile, figure } = mount({ question: question({ card: { ...CARD, pictures: ['look-list@1'] } }) });
    expect(q('.plan-board__recommend').textContent).toContain('Margo recommends: A list — A list reads quickest in the shop.');
    // Recommended option is first in display order, then the card's own order.
    expect(opts().map((node) => node.dataset['option'])).toEqual(['list', 'grid', 'scan']);
    const first = radios()[0]!;
    expect(first.querySelector('.plan-board__chip')?.textContent).toBe('Recommended');
    expect(radios()[1]!.querySelector('.plan-board__chip')).toBeNull();
    expect(first.querySelector('.plan-board__label')?.textContent).toBe('A list');
    expect(first.querySelector('.plan-board__consequence')?.textContent).toBe('One item a row, running low on top.');
    expect(first.querySelector('.plan-board__tradeoffs')?.textContent).toContain('Slower to tap than cards.');
    expect(tile).toHaveBeenCalledWith({ planId: PLAN, place: 'board:board-layout:list', refs: ['look-list@1'], label: 'A list' });
    expect(tile).toHaveBeenCalledWith({ planId: PLAN, place: 'board:board-layout:grid', refs: ['look-grid@1'], label: 'A grid' });
    expect(figure).toHaveBeenCalledWith({ planId: PLAN, place: 'board:board-layout', refs: ['look-list@1'], label: 'How should the pantry look?' });
    expect(q('.plan-board__pick .stub-picture').dataset['place']).toBe('board:board-layout:list');
  });

  it('is a radio group with a roving tab stop and arrow, Home, End, Space and Enter keys', () => {
    mount();
    const group = q('.plan-board__options');
    expect(group.getAttribute('role')).toBe('radiogroup');
    expect(radios().map((node) => node.getAttribute('aria-checked'))).toEqual(['true', 'false', 'false']);
    expect(radios().map((node) => node.tabIndex)).toEqual([0, -1, -1]);
    const press = (key: string, target: HTMLElement): void => {
      target.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
    };
    radios()[0]!.focus();
    press('ArrowRight', radios()[0]!);
    expect(radios()[1]!.getAttribute('aria-checked')).toBe('true');
    expect(document.activeElement).toBe(radios()[1]);
    expect(radios().map((node) => node.tabIndex)).toEqual([-1, 0, -1]);
    press('End', radios()[1]!);
    expect(radios()[2]!.getAttribute('aria-checked')).toBe('true');
    press('ArrowRight', radios()[2]!);
    expect(radios()[0]!.getAttribute('aria-checked')).toBe('true');
    press('ArrowLeft', radios()[0]!);
    expect(radios()[2]!.getAttribute('aria-checked')).toBe('true');
    press('Home', radios()[2]!);
    expect(radios()[0]!.getAttribute('aria-checked')).toBe('true');
    press(' ', radios()[1]!);
    expect(radios()[1]!.getAttribute('aria-checked')).toBe('true');
    press('Enter', radios()[2]!);
    expect(radios()[2]!.getAttribute('aria-checked')).toBe('true');
    expect(opts().find((node) => node.dataset['option'] === 'scan')?.dataset['active']).toBe('true');
  });

  it('posts one approval with the chosen option, note and released heists; a double press sends once', async () => {
    let release: (value: PlanBuildApprovedJson) => void = () => undefined;
    const onApprove = vi.fn<(input: PlanBuildApproveInput) => Promise<PlanBuildApprovedJson>>(() => new Promise((resolve) => { release = resolve; }));
    mount({ onApprove });
    const note = q<HTMLTextAreaElement>('.plan-board__note');
    note.value = 'Keep it one tap in the shop.';
    note.dispatchEvent(new Event('input', { bubbles: true }));
    // Pick the second option.
    radios()[1]!.click();
    approveBtn().click();
    approveBtn().click();
    expect(onApprove).toHaveBeenCalledTimes(1);
    expect(onApprove).toHaveBeenCalledWith({
      revision: 1, sha256: 'a'.repeat(64), selected: ['shared-list', 'barcode-scanning'], blueprintFile: false,
      decision: { key: 'board-layout', optionId: 'grid', note: 'Keep it one tap in the shop.', cardRevision: 1 },
    });
    expect(approveBtn().textContent).toBe('Approving…');
    expect(approveBtn().getAttribute('aria-disabled')).toBe('true');
    release(APPROVED);
    await Promise.resolve();
    await Promise.resolve();
    expect(q('.plan-board__status').textContent).toContain('Choice approved: A grid.');
    approveBtn().click();
    expect(onApprove).toHaveBeenCalledTimes(2);
  });

  it('includes the Blueprint copy when it is not current, and sends the answered choice and note when the board was answered separately', async () => {
    const { onApprove } = mount({
      question: question({ status: 'answered', answer: { kind: 'option', optionId: 'scan' }, note: 'Camera first.' }),
      build: build({ blueprintFile: { path: '.gru-command/plans/pantry-pal.md', current: false } }),
    });
    expect(radios().find((node) => node.dataset['option'] === 'scan')?.getAttribute('aria-checked')).toBe('true');
    expect(q<HTMLTextAreaElement>('.plan-board__note').value).toBe('Camera first.');
    expect(q('.plan-board__status').textContent).toBe('Chosen: Scan first.');
    approveBtn().click();
    await Promise.resolve();
    await Promise.resolve();
    expect(onApprove).toHaveBeenCalledWith(expect.objectContaining({
      selected: ['shared-list', 'barcode-scanning'], blueprintFile: true,
      decision: { key: 'board-layout', optionId: 'scan', note: 'Camera first.', cardRevision: 1 },
    }));
  });

  it('keeps the note and choice when the route refuses, showing its words', async () => {
    const onApprove = vi.fn(async () => { throw new Error('question "board-layout" is not the card that was shown (it is at revision 2, not 1): show the card as it is now and answer that'); });
    mount({ onApprove });
    radios()[1]!.click();
    const note = q<HTMLTextAreaElement>('.plan-board__note');
    note.value = 'Do not lose this.';
    note.dispatchEvent(new Event('input', { bubbles: true }));
    approveBtn().click();
    await Promise.resolve();
    await Promise.resolve();
    expect(q('.plan-board__error').textContent).toContain('is not the card that was shown');
    expect(q('.plan-board__error').hidden).toBe(false);
    expect(note.value).toBe('Do not lose this.');
    expect(radios()[1]!.getAttribute('aria-checked')).toBe('true');
    expect(approveBtn().getAttribute('aria-disabled')).not.toBe('true');
  });

  it('disables Approve with the route\'s words while Margo works, the board is stale, a released heist is blocked, the draft is unagreed, or a note waits', () => {
    const waits = (extra: Partial<PlanBoardOptions>): string => {
      mount(extra);
      expect(approveBtn().getAttribute('aria-disabled')).toBe('true');
      return q('.plan-board__wait').textContent ?? '';
    };
    expect(waits({ turn: 'thinking' })).toContain('Margo is working on the plan.');
    expect(waits({ turn: 'queued' })).toContain('Margo is about to work on the plan.');
    expect(waits({ revision: 2 })).toBe('Reading the newest version…');
    expect(waits({ build: null })).toBe('Reading the newest build plan…');
    expect(waits({ build: build({ shape: 'drafting' }) })).toContain('This is a draft');
    expect(waits({ build: build({ repo: null }) })).toContain('has no repository yet');
    expect(waits({ build: build({ notesWaiting: [{ id: 'n1', on: 'What this is' }] }) })).toContain('has not closed your note n1');
    expect(waits({ archived: true })).toContain('archived');
    expect(waits({ question: question({ status: 'withdrawn' }) })).toContain('took this board back');
    expect(waits({ question: question({ card: { ...CARD, board: { releases: ['gone-heist'] } } }) })).toContain('"gone-heist"');
    expect(waits({
      build: build({ holds: [
        { key: 'board-layout', reason: 'waiting', steps: [], wholePlan: false, heists: ['shared-list', 'barcode-scanning'], board: true },
        { key: 'sign-in', reason: 'waiting', steps: [{ id: 'sign-in', title: 'Sign in' }], wholePlan: false, heists: ['shared-list'] },
      ] }),
    })).toBe('Shared list: Waits on your answer.');
    // With everything in order it is enabled.
    mount();
    expect(approveBtn().getAttribute('aria-disabled')).toBeNull();
    expect(q('.plan-board__wait').hidden).toBe(true);
  });

  it('Ask for another take sends a message about the card without answering it', async () => {
    const { onAsk, onApprove } = mount();
    q<HTMLButtonElement>('.plan-board__ask').click();
    await Promise.resolve();
    await Promise.resolve();
    expect(onAsk).toHaveBeenCalledWith('Another take, please: what would this look like another way?');
    expect(onApprove).not.toHaveBeenCalled();
    expect(q('.plan-board__status').textContent).toContain('Asked Margo for another take');
    const box = q<HTMLInputElement>('.plan-board__ask-box');
    box.value = 'Show a darker look';
    q<HTMLButtonElement>('.plan-board__ask').click();
    await Promise.resolve();
    await Promise.resolve();
    expect(onAsk).toHaveBeenLastCalledWith('Show a darker look');
    expect(box.value).toBe('');
    expect(radios()[0]!.getAttribute('aria-checked')).toBe('true');
  });

  it('reads the board history only when opened, shows it, and keeps it while open', async () => {
    const onHistory = vi.fn(async () => [
      { kind: 'published' as const, at: 't1', cardRevision: 1, by: { kind: 'planner' as const }, releases: ['shared-list'], card: { ...CARD, recommendedOption: 'list', recommendation: 'A list reads quickest.' } },
      { kind: 'answered' as const, at: 't2', cardRevision: 1, by: 'owner' as const, optionId: 'grid', note: 'Grid please.', says: 'A grid', changed: false },
      { kind: 'approved' as const, at: 't3', approvalId: 'v1-x', optionId: 'grid', note: 'Grid please.', says: 'A grid' },
    ]);
    mount({ onHistory });
    expect(onHistory).not.toHaveBeenCalled();
    q<HTMLButtonElement>('.plan-board__history-btn').click();
    expect(onHistory).toHaveBeenCalledTimes(1);
    await Promise.resolve();
    await Promise.resolve();
    expect(q('.plan-board__history').hidden).toBe(false);
    expect([...document.querySelectorAll('.plan-board__history-item')].map((node) => node.textContent)).toEqual([
      'Margo published the board: 3 options, releasing 1 heist.',
      'You answered: A grid (note: Grid please.).',
      'Approved: A grid (note: Grid please.).',
    ]);
    q<HTMLButtonElement>('.plan-board__history-btn').click();
    expect(q('.plan-board__history').hidden).toBe(true);
    q<HTMLButtonElement>('.plan-board__history-btn').click();
    expect(onHistory).toHaveBeenCalledTimes(1);
    expect(q('.plan-board__history').hidden).toBe(false);
  });

  it('stacks on a phone with next/previous flipping the shown option without changing the choice', () => {
    mount();
    const flip = q('.plan-board__flip');
    const next = [...flip.querySelectorAll<HTMLButtonElement>('button')].find((node) => node.textContent?.includes('Next'))!;
    const prev = [...flip.querySelectorAll<HTMLButtonElement>('button')].find((node) => node.textContent?.includes('Previous'))!;
    expect(opts().find((node) => node.dataset['active'] === 'true')?.dataset['option']).toBe('list');
    next.click();
    expect(opts().find((node) => node.dataset['active'] === 'true')?.dataset['option']).toBe('grid');
    expect(radios().find((node) => node.getAttribute('aria-checked') === 'true')?.dataset['option']).toBe('list');
    expect(q('.plan-board__flip-status').textContent).toBe('Option 2 of 3: A grid');
    prev.click();
    expect(opts().find((node) => node.dataset['active'] === 'true')?.dataset['option']).toBe('list');
    expect(q('.plan-board__flip-status').textContent).toBe('Option 1 of 3: A list · selected');
  });

  it('sits in the question deck in place of the generic options tiles, and the deck leaves its keys to the board', () => {
    const root = document.createElement('div');
    document.body.append(root);
    const onAnswer = vi.fn(async () => undefined);
    const onPark = vi.fn(async () => undefined);
    const onApprove = vi.fn(async () => APPROVED);
    const deck = mountPlanDeck(root, {
      planName: 'Pantry Pal', questions: [question()], hasFlow: false, onShowFlow: () => undefined,
      onAnswer, onPark, onAsk: async () => undefined, onClose: () => undefined,
      board: (host, q) => {
        mountPlanBoard(host, {
          planId: PLAN, planName: 'Pantry Pal', question: q, document: DOCUMENT, build: build(), revision: 1,
          turn: 'idle', archived: false,
          pictures: {
            figure: (opts) => { const node = document.createElement('div'); node.dataset['place'] = opts.place; return node; },
            tile: (opts) => {
              const picture = document.createElement('span'); picture.className = 'stub-picture';
              const larger = document.createElement('button'); larger.type = 'button'; larger.textContent = 'Larger';
              return { picture, larger, describedBy: `desc-${opts.place}` };
            },
          },
          onApprove, onAsk: async () => undefined,
        });
      },
    });
    expect(root.querySelectorAll('.plan-deck__tiles')).toHaveLength(0);
    expect(root.querySelector('.plan-deck__board .plan-board')).not.toBeNull();
    const radiosInDeck = [...root.querySelectorAll<HTMLButtonElement>('.plan-board__pick')];
    expect(radiosInDeck.map((node) => node.dataset['option'])).toEqual(['list', 'grid', 'scan']);
    // Deck keyboard commands do not answer the card or lock a hidden draft:
    // the board owns its radio keys.
    radiosInDeck[0]!.focus();
    radiosInDeck[0]!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true }));
    expect(radiosInDeck[1]!.getAttribute('aria-checked')).toBe('true');
    expect(onAnswer).not.toHaveBeenCalled();
    // The board's own Approve is the one path that records the choice and its heists.
    document.querySelector<HTMLButtonElement>('.plan-board__approve')!.click();
    expect(onApprove).toHaveBeenCalledTimes(1);
    deck.destroy();
  });
});
