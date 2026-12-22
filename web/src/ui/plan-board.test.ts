// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { BlueprintDocument, BuildPlan } from '../../../src/plans/blueprint-doc.js';
import type { PlanBuildApproveInput, PlanBuildApprovedJson, PlanBuildJson } from '../lib/plan-client.js';
import type { PlanCardJson, PlanQuestionJson } from '../lib/plan-deck.js';
import { mountPlanBoard, type PlanBoardHandle, type PlanBoardOptions, type PlanBoardPictures } from './plan-board.js';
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
  readonly handle: PlanBoardHandle;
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
    larger.textContent = `See larger: ${opts.label ?? ''}`;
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
  const handle = mountPlanBoard(root, options);
  return { root, handle, options, onApprove, onAsk, tile, figure };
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

  it('shows a radio mark on every option and reads Chosen on the picked one, Choose this on the rest', () => {
    mount();
    const states = (): (string | null)[] => radios().map((node) => node.querySelector('.plan-board__state')?.textContent ?? null);
    for (const radio of radios()) {
      const mark = radio.querySelector('.plan-board__mark');
      expect(mark).not.toBeNull();
      // The radio role says checked: the mark and its words are for the eye.
      expect(mark!.closest('[aria-hidden="true"]')).not.toBeNull();
      expect(radio.querySelector('.plan-board__state')!.closest('[aria-hidden="true"]')).not.toBeNull();
    }
    // The recommended option stays picked to begin with.
    expect(states()).toEqual(['Chosen', 'Choose this', 'Choose this']);
    radios()[2]!.click();
    expect(states()).toEqual(['Choose this', 'Choose this', 'Chosen']);
    expect(radios()[2]!.getAttribute('aria-checked')).toBe('true');
  });

  it('puts each option\'s See larger, as the picture builder words it, beside the option\'s button', () => {
    const four = ['look-grid@1', 'look-list@1', 'pantry-scan@1', 'look-tiles@1'];
    const { tile } = mount({ question: question({ card: { ...CARD, options: CARD.options.map((option) => (option.id === 'grid' ? { ...option, pictures: four } : option)) } }) });
    expect(tile).toHaveBeenCalledTimes(2);
    expect(tile.mock.calls.map(([opts]) => [opts.label, opts.refs.length])).toEqual([['A list', 1], ['A grid', 4]]);
    const larger = (id: string): HTMLButtonElement => q<HTMLButtonElement>(`.plan-board__option[data-option="${id}"] > button.plan-board__larger`);
    // One place owns the words (the picture builder); the board keeps them.
    expect(larger('grid').textContent).toBe('See larger: A grid');
    expect(larger('list').textContent).toBe('See larger: A list');
  });

  it('on BUILD opens the same board in a wide view over the page; Escape or Close brings it back with focus on Wider', async () => {
    mount();
    expect(document.querySelector('.plan-board__wider')).toBeNull();
    const { root, handle } = mount({ wider: true });
    const wider = q<HTMLButtonElement>('.plan-board__wider');
    expect(wider.textContent).toBe('Wider');
    radios()[1]!.click();
    wider.focus();
    const pickFocus = vi.spyOn(radios()[1]!, 'focus');
    wider.click();
    // The same board, its pick kept, moves into a dialog over the page. It
    // opens at its top: the pick takes focus without scrolling the question
    // away, and Approve with its wait line, status and refusal sit together
    // in the foot the wide view holds in sight.
    expect(pickFocus).toHaveBeenLastCalledWith({ preventScroll: true });
    const foot = q('.plan-board__foot');
    expect(['.plan-board__approve', '.plan-board__wait', '.plan-board__status', '.plan-board__error'].every((selector) => foot.querySelector(selector) !== null)).toBe(true);
    const dialog = q('.gru-modal [role="dialog"]');
    expect(dialog.classList.contains('plan-board-wide__card')).toBe(true);
    expect(dialog.querySelector('.plan-board')).toBe(handle.root);
    expect(handle.root.classList.contains('plan-board--wide')).toBe(true);
    expect(root.querySelector('.plan-board')).toBeNull();
    expect(radios()[1]!.getAttribute('aria-checked')).toBe('true');
    expect(wider.hidden).toBe(true);
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    expect(document.querySelector('.gru-modal')).toBeNull();
    expect(root.querySelector('.plan-board')).toBe(handle.root);
    expect(handle.root.classList.contains('plan-board--wide')).toBe(false);
    expect(wider.hidden).toBe(false);
    expect(document.activeElement).toBe(wider);
    // The Close button does the same.
    wider.click();
    q<HTMLButtonElement>('.gru-modal .gru-modal__close').click();
    expect(document.querySelector('.gru-modal')).toBeNull();
    expect(root.querySelector('.plan-board')).toBe(handle.root);
    expect(document.activeElement).toBe(wider);
    // A board that goes while wide takes its view with it.
    wider.click();
    handle.destroy();
    expect(document.querySelector('.gru-modal')).toBeNull();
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
    // Once approved the board stays completed: pressing again sends nothing.
    expect(approveBtn().textContent).toBe('Choice approved');
    expect(approveBtn().getAttribute('aria-disabled')).toBe('true');
    approveBtn().click();
    expect(onApprove).toHaveBeenCalledTimes(1);
  });

  it('in a game plan sends a profile for each released heist the Blueprint gives none: the waves\' pick, else engineer', async () => {
    const choices = [
      { profile: 'designer', runtime: 'claude-code', model: 'fable', thinkingLevel: 'default' },
      { profile: 'engineer', runtime: 'claude-code', model: 'opus', thinkingLevel: 'default' },
    ] as const;
    const withOne = { ...DOCUMENT, build: { heists: BUILD.heists.map((heist) => (heist.key === 'barcode-scanning' ? { ...heist, profile: 'quick' as const } : heist)) } } as BlueprintDocument;
    const game = (profileFor?: (key: string) => string | undefined) => mount({
      document: withOne, build: build({ gameDev: true, profiles: choices }), ...(profileFor === undefined ? {} : { profileFor }),
    });
    const sent = async (m: Mounted) => {
      radios()[1]!.click();
      approveBtn().click();
      await Promise.resolve();
      return (m.onApprove.mock.calls[0]![0] as { profiles?: Record<string, string> }).profiles;
    };
    // Shared list has none in the Blueprint: it goes as GC's default.
    expect(await sent(game())).toEqual({ 'shared-list': 'engineer' });
    // A profile picked on the waves goes with the board's approval too.
    expect(await sent(game((key) => (key === 'shared-list' ? 'designer' : key === 'barcode-scanning' ? 'engineer' : undefined))))
      .toEqual({ 'shared-list': 'designer', 'barcode-scanning': 'engineer' });
  });

  it('includes the Blueprint copy when it is not current, and shows an answered board read-only with its chosen option, note and history', async () => {
    const onHistory = vi.fn(async () => [{
      kind: 'answered' as const, at: 't', cardRevision: 1, by: 'owner' as const, optionId: 'scan', note: 'Camera first.', says: 'Scan first', changed: false,
    }]);
    const { onApprove } = mount({
      question: question({ status: 'answered', answer: { kind: 'option', optionId: 'scan' }, note: 'Camera first.' }),
      build: build({ blueprintFile: { path: '.gru-command/plans/pantry-pal.md', current: false } }),
      onHistory,
    });
    expect(radios().find((node) => node.dataset['option'] === 'scan')?.getAttribute('aria-checked')).toBe('true');
    expect(q<HTMLTextAreaElement>('.plan-board__note').value).toBe('Camera first.');
    expect(q<HTMLTextAreaElement>('.plan-board__note').readOnly).toBe(true);
    expect(q('.plan-board__status').textContent).toBe('Chosen: Scan first.');
    expect(approveBtn().getAttribute('aria-disabled')).toBe('true');
    expect(q('.plan-board__wait').textContent).toBe('This board was answered: Scan first.');
    approveBtn().click();
    expect(onApprove).not.toHaveBeenCalled();
    // History stays readable on a read-only board.
    q<HTMLButtonElement>('.plan-board__history-btn').click();
    await Promise.resolve();
    await Promise.resolve();
    expect(q('.plan-board__history-item').textContent).toContain('You answered: Scan first (note: Camera first.).');
    // An open board with the copy not current still sends blueprintFile true.
    const open = mount({ build: build({ blueprintFile: { path: '.gru-command/plans/pantry-pal.md', current: false } }) });
    open.handle.root.querySelector<HTMLButtonElement>('.plan-board__approve')!.click();
    await Promise.resolve();
    await Promise.resolve();
    expect(open.onApprove).toHaveBeenCalledWith(expect.objectContaining({
      selected: ['shared-list', 'barcode-scanning'], blueprintFile: true,
      decision: { key: 'board-layout', optionId: 'list', note: null, cardRevision: 1 },
    }));
  });

  it('names the released heists and destination, and adjusts the label when nothing is released or already handed over', async () => {
    const standard = mount();
    expect(q('.plan-board__releases').textContent).toBe('Releases for the build: Shared list and Barcode scanning. Build in pantry.');
    // The button names the pick, and says when approving also builds.
    expect(approveBtn().textContent).toBe('Approve and build: A list');
    radios()[1]!.click();
    expect(approveBtn().textContent).toBe('Approve and build: A grid');
    standard.handle.destroy();

    const none = mount({ question: question({ card: { ...CARD, board: { releases: [] } } }) });
    expect(q('.plan-board__releases').textContent).toBe('This board records your choice; it releases no heists. Build in pantry.');
    expect(approveBtn().textContent).toBe('Approve: A list');
    expect(approveBtn().getAttribute('aria-disabled')).toBeNull();
    approveBtn().click();
    await Promise.resolve();
    await Promise.resolve();
    expect(none.onApprove).toHaveBeenCalledWith(expect.objectContaining({ selected: [], decision: expect.objectContaining({ optionId: 'list' }) }));
    none.handle.destroy();

    const handed = mount({
      build: build({
        heists: [
          { key: 'shared-list', title: 'Shared list', handover: 'handed-over', entry: { id: 'e1', state: 'admitted', job: 'working' }, base: null, changes: [], moves: [] },
          { key: 'barcode-scanning', title: 'Barcode scanning', handover: 'handed-over', entry: { id: 'e2', state: 'admitted', job: 'working' }, base: null, changes: [], moves: [] },
        ],
        holds: [],
      }),
    });
    expect(q('.plan-board__releases').textContent).toBe('Already handed over: Shared list and Barcode scanning. Build in pantry.');
    expect(approveBtn().textContent).toBe('Approve: A list');
    handed.handle.destroy();

    mount({ build: build({ repo: null }) });
    expect(q('.plan-board__wait').textContent).toBe('Pantry Pal has no repository yet: name it on the build plan\'s waves view, then approve the board.');
    expect(approveBtn().getAttribute('aria-disabled')).toBe('true');
  });

  it('says released heists handed over but not started go again with the choice, and labels the approval as a build (#745 review)', () => {
    mount({
      build: build({
        heists: [
          { key: 'shared-list', title: 'Shared list', handover: 'handed-over', entry: { id: 'e1', state: 'waiting', job: null }, base: null, changes: [], moves: [] },
          { key: 'barcode-scanning', title: 'Barcode scanning', handover: 'handed-over', entry: { id: 'e2', state: 'admitted', job: 'working' }, base: null, changes: [], moves: [] },
        ],
        holds: [],
      }),
    });
    expect(q('.plan-board__releases').textContent).toBe('Releases for the build: Shared list and Barcode scanning. Shared list goes again, carrying your choice; Barcode scanning has started and keeps its work. Build in pantry.');
    expect(approveBtn().textContent).toBe('Approve and build: A list');
  });

  it('offers the press while another board holds a heist that goes, sends every tick the route makes, and says what goes along and still waits (#819)', async () => {
    const heists = [...BUILD.heists, { key: 'quick-add', title: 'Quick add', goal: 'Add fast.', verify: 'It lands.', covers: ['R1'], after: ['shared-list'], because: 'it uses the list' }];
    const queued = (key: string, title: string, handover: 'handed-over' | 'changed', moves: readonly string[] = []) => ({ key, title, handover, entry: { id: key, state: 'waiting' as const, job: null }, base: null, changes: [], moves });
    const hold = (key: string, held: readonly string[]) => ({ key, reason: 'waiting' as const, steps: [], wholePlan: false, heists: held, board: true as const });
    const { onApprove } = mount({
      question: question({ card: { ...CARD, board: { releases: ['shared-list'] } } }),
      document: { ...DOCUMENT, build: { heists } } as unknown as BlueprintDocument,
      build: build({
        heists: [queued('shared-list', 'Shared list', 'handed-over', ['quick-add']), queued('barcode-scanning', 'Barcode scanning', 'handed-over'), queued('quick-add', 'Quick add', 'changed')],
        holds: [hold('board-layout', ['shared-list']), hold('board-scan', ['shared-list', 'quick-add'])],
      }),
    });
    expect(q('.plan-board__releases').textContent).toBe('Releases for the build: Shared list. Shared list goes again, carrying your choice. Quick add goes along. Shared list and Quick add still wait for your choice on another board. Build in pantry.');
    expect(approveBtn().getAttribute('aria-disabled')).toBeNull();
    approveBtn().click();
    await Promise.resolve();
    expect(onApprove).toHaveBeenCalledWith(expect.objectContaining({ selected: ['shared-list', 'quick-add'] }));
  });

  it('updates in place from a fresh Blueprint and build view, revalidating releases and keeping the owner\'s note and choice', () => {
    const { handle, root } = mount();
    const note = q<HTMLTextAreaElement>('.plan-board__note');
    note.value = 'Keep this note.';
    note.dispatchEvent(new Event('input', { bubbles: true }));
    radios()[1]!.click();
    expect(radios()[1]!.getAttribute('aria-checked')).toBe('true');
    const renamed = {
      ...DOCUMENT,
      build: {
        heists: [
          { key: 'shared-list', title: 'Shared list, renamed', goal: 'One list for both.', verify: 'Both see it.', covers: ['R1'], after: [], because: null },
          { key: 'barcode-scanning', title: 'Barcode scanning', goal: 'Scan adds it.', verify: 'A scan adds it.', covers: ['R1'], after: [], because: null },
        ],
      },
    } as unknown as BlueprintDocument;
    handle.update({
      planId: PLAN, planName: 'Pantry Pal', question: question(), document: renamed, build: build(), revision: 1, turn: 'idle', archived: false,
      pictures: { figure: vi.fn(() => document.createElement('div')), tile: vi.fn() }, onApprove: async () => APPROVED, onAsk: async () => undefined,
    } satisfies PlanBoardOptions);
    expect(q('.plan-board__releases').textContent).toBe('Releases for the build: Shared list, renamed and Barcode scanning. Build in pantry.');
    expect(note.value).toBe('Keep this note.');
    expect(radios()[1]!.getAttribute('aria-checked')).toBe('true');
    // The same key with a build plan that lost a released heist refuses loud.
    const dropped = {
      ...DOCUMENT,
      build: { heists: [{ key: 'shared-list', title: 'Shared list', goal: 'One list for both.', verify: 'Both see it.', covers: ['R1'], after: [], because: null }] },
    } as unknown as BlueprintDocument;
    handle.update({
      planId: PLAN, planName: 'Pantry Pal', question: question(), document: dropped, build: build(), revision: 1, turn: 'idle', archived: false,
      pictures: { figure: vi.fn(() => document.createElement('div')), tile: vi.fn() }, onApprove: async () => APPROVED, onAsk: async () => undefined,
    });
    expect(q('.plan-board__wait').textContent).toContain('"barcode-scanning"');
    expect(approveBtn().getAttribute('aria-disabled')).toBe('true');
    expect(note.value).toBe('Keep this note.');
    expect(radios()[1]!.getAttribute('aria-checked')).toBe('true');
    // A turn starting elsewhere updates the wait state in place too.
    handle.update({
      planId: PLAN, planName: 'Pantry Pal', question: question(), document: DOCUMENT, build: build(), revision: 1, turn: 'thinking', archived: false,
      pictures: { figure: vi.fn(() => document.createElement('div')), tile: vi.fn() }, onApprove: async () => APPROVED, onAsk: async () => undefined,
    });
    expect(q('.plan-board__wait').textContent).toContain('Margo is working on the plan.');
    expect(note.value).toBe('Keep this note.');
    // A parent may update while its re-render has the host detached (FOR YOU
    // rebuilding its row list): the frame must already show the new state
    // when the host is put back.
    root.remove();
    handle.update({
      planId: PLAN, planName: 'Pantry Pal', question: question(), document: DOCUMENT, build: build(), revision: 1, turn: 'idle', archived: false,
      pictures: { figure: vi.fn(() => document.createElement('div')), tile: vi.fn() }, onApprove: async () => APPROVED, onAsk: async () => undefined,
    });
    expect(root.querySelector<HTMLElement>('.plan-board__wait')!.hidden).toBe(true);
    expect(root.querySelector<HTMLButtonElement>('.plan-board__approve')!.getAttribute('aria-disabled')).toBeNull();
    document.body.append(root);
    expect(note.value).toBe('Keep this note.');
  });

  it('supports read-only mounts for an older Blueprint revision or archived plan, and shows an approved board read-only', () => {
    const older = mount({ readOnlyReason: 'You are reading an older Blueprint version: return to the latest version to approve this board.' });
    expect(q('.plan-board__wait').textContent).toContain('older Blueprint version');
    expect(approveBtn().getAttribute('aria-disabled')).toBe('true');
    expect(q<HTMLTextAreaElement>('.plan-board__note').readOnly).toBe(true);
    radios()[1]!.click();
    expect(radios()[0]!.getAttribute('aria-checked')).toBe('true');
    older.handle.destroy();

    mount({ archived: true });
    expect(q('.plan-board__wait').textContent).toContain('archived');
    expect(approveBtn().getAttribute('aria-disabled')).toBe('true');

    const approvedBuild = build({
      approvals: [{
        approvalId: 'v1-abc', planId: PLAN, revision: 1, sha256: 'a'.repeat(64), selected: ['shared-list'], moved: [], cancelled: [], blueprintFile: false, repo: 'pantry', after: null, approvedAt: 't',
        boardDecision: { key: 'board-layout', optionId: 'grid', note: 'Grid please.', says: 'A grid' },
      }],
    });
    const approved = mount({ build: approvedBuild });
    expect(q('.plan-board__status').textContent).toBe('Approved: A grid (note: Grid please.).');
    expect(q('.plan-board__wait').textContent).toBe('This choice was approved: A grid.');
    expect(approveBtn().getAttribute('aria-disabled')).toBe('true');
    approved.handle.destroy();
  });

  it('keeps element ids and focus keys unique across two mounts of the same card and controls focus keys for FOR YOU', () => {
    const first = mount({ focusPrefix: 'board:band:plan-pantry:board-layout', draft: { optionId: 'grid', note: 'Grid note.' } });
    const secondRoot = document.createElement('div');
    document.body.append(secondRoot);
    const second = mountPlanBoard(secondRoot, {
      planId: PLAN, planName: 'Pantry Pal', question: question(), document: DOCUMENT, build: build(), revision: 1, turn: 'idle', archived: false,
      focusPrefix: 'board:bell:plan-pantry:board-layout',
      pictures: {
        figure: vi.fn(() => document.createElement('div')),
        tile: vi.fn((opts: Parameters<PlanBoardPictures['tile']>[0]) => {
          const picture = document.createElement('span'); picture.className = 'stub-picture'; picture.dataset['place'] = opts.place;
          const larger = document.createElement('button'); larger.type = 'button'; larger.textContent = 'See larger';
          return { picture, larger, describedBy: `desc-${opts.place}` };
        }),
      },
      onApprove: async () => APPROVED, onAsk: async () => undefined,
    });
    const ids = [...document.querySelectorAll<HTMLElement>('.plan-board [id]')].map((node) => node.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const label of [...document.querySelectorAll<HTMLLabelElement>('.plan-board__note-label, .plan-board__ask-label')]) {
      expect(document.getElementById(label.htmlFor)).not.toBeNull();
    }
    expect(secondRoot.querySelector('.plan-board__pick')?.getAttribute('data-owner-focus-key')).toBe('board:bell:plan-pantry:board-layout:option:list');
    expect(first.root.querySelector('.plan-board__note')?.getAttribute('data-owner-focus-key')).toBe('board:band:plan-pantry:board-layout:note');
    // A draft carries the owner's chosen option and note onto a reworded mount.
    const draftNote = first.root.querySelector<HTMLTextAreaElement>('.plan-board__note')!;
    expect(draftNote.value).toBe('Grid note.');
    expect(first.root.querySelectorAll('.plan-board__pick')[1]!.getAttribute('aria-checked')).toBe('true');
    first.handle.destroy();
    second.destroy();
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
    expect(waits({ build: build({ shape: 'drafting' }) })).toBe('This is a draft: agree the Blueprint with Margo first, then approve its build plan.');
    // A GC that offers the press (#808): the way there is the build plan's Agree.
    for (const agree of [{ ready: true, words: null }, { ready: false, words: 'A card waits.' }]) {
      expect(waits({ build: build({ shape: 'drafting', agree }) })).toBe('This is a draft: agree the Blueprint first (Agree the Blueprint, on the build plan), then approve your choice here.');
    }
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
    // The shown option is the radiogroup's one tab stop on a phone.
    expect(radios().map((node) => node.tabIndex)).toEqual([-1, 0, -1]);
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
          turn: 'idle', archived: false, embedded: true,
          pictures: {
            figure: (opts) => { const node = document.createElement('div'); node.dataset['place'] = opts.place; return node; },
            tile: (opts) => {
              const picture = document.createElement('span'); picture.className = 'stub-picture';
              const larger = document.createElement('button'); larger.type = 'button'; larger.textContent = 'See larger';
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
    // The deck draws the question once; the embedded board omits its own head.
    expect(root.querySelectorAll('.plan-deck__question')).toHaveLength(1);
    expect(root.querySelector('.plan-board__question')).toBeNull();
    expect(root.querySelector('.plan-board__context')).toBeNull();
    // The deck's keys hint no longer promises shortcuts on a board card.
    expect(root.querySelector('.plan-deck__keys')?.textContent).toBe('Keys: the board has its own controls · Escape closes the deck');
    // From the initially focused card itself, Enter, number keys, C and M do
    // nothing: a board is never answered through /answer.
    const deckCard = root.querySelector<HTMLElement>('.plan-deck__card')!;
    deckCard.focus();
    for (const key of ['Enter', '1', '2', 'm', 'M', 'c', 'C']) {
      deckCard.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
    }
    expect(onAnswer).not.toHaveBeenCalled();
    expect(radiosInDeck[0]!.getAttribute('aria-checked')).toBe('true');
    // The board owns its radio keys.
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
