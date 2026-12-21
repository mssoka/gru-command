// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PlanBoardView } from '../lib/board-protocol.js';
import { ownerPlanRows, type OwnerPlanRow, type OwnerPrRow } from '../lib/owner-band.js';
import { PlanForYouBand, type PlanForYouHooks, type PlanForYouInput } from './plan-for-you.js';

const PANTRY = 'plan-0000000000a1';

function pantry(extra: Partial<PlanBoardView> = {}): PlanBoardView {
  return {
    id: PANTRY, name: 'Pantry Pal', blueprintRevision: 3, shape: 'agreed', openQuestions: 2, oldestWaitingAt: '2026-12-19T09:45:00.000Z',
    updatedAt: '2026-12-19T09:00:00.000Z', build: null,
    boards: [{ key: 'layout', question: 'How should the pantry look?', optionCount: 3, recommendedLabel: 'A list', askedAt: '2026-12-19T09:50:00.000Z', releaseCount: 2 }],
    ...extra,
  };
}

function readyBuild(): readonly OwnerPlanRow[] {
  return ownerPlanRows([pantry({ openQuestions: 0, boards: [], build: { total: 5, merged: 0, ready: 0, failed: 0, held: 0, started: false, unreadable: false, approvable: true } })]);
}

function prRow(): OwnerPrRow {
  const pr = { id: 'owner-pr:j1', jobId: 'j1', jobTitle: 'Shared list', repo: 'pantry-pal', prUrl: 'https://github.com/acme/pantry-pal/pull/7', sha: 'a'.repeat(40), checkedAt: '2026-12-19T09:58:00.000Z', plan: { id: PANTRY, name: 'Pantry Pal' } };
  return { kind: 'pr', actionId: pr.id, ts: pr.checkedAt, pr };
}

/** `count` of the plan's pull requests, newest first, every one newer than
 * its board and its build plan: BUILD's order puts them first. */
function prRows(count: number): OwnerPrRow[] {
  return Array.from({ length: count }, (_, index): OwnerPrRow => {
    const at = `2026-12-19T10:${String(50 - index).padStart(2, '0')}:00.000Z`;
    const pr = { ...prRow().pr, id: `owner-pr:j${index + 1}`, jobId: `j${index + 1}`, jobTitle: `Heist ${index + 1}`, checkedAt: at };
    return { kind: 'pr', actionId: pr.id, ts: at, pr };
  });
}

function band(options: { phone?: boolean; lend?: boolean } = {}) {
  vi.stubGlobal('matchMedia', (query: string) => ({ matches: options.phone === true && query.includes('max-width: 640px'), media: query, addEventListener: () => undefined, removeEventListener: () => undefined }));
  const root = document.createElement('section');
  document.body.append(root);
  const lent: (HTMLElement | null)[] = [];
  let lends = options.lend !== false;
  const hooks = {
    openDeck: vi.fn<PlanForYouHooks['openDeck']>(),
    mountBoard: vi.fn<PlanForYouHooks['mountBoard']>((host) => {
      const board = document.createElement('div');
      board.className = 'plan-board';
      const choose = document.createElement('button');
      choose.textContent = 'Choose';
      board.append(choose);
      host.append(board);
      return true;
    }),
    lendBuild: vi.fn<PlanForYouHooks['lendBuild']>((host) => {
      lent.push(host);
      if (host === null || !lends) return false;
      const approve = document.createElement('button');
      approve.textContent = 'Approve';
      host.append(approve);
      return true;
    }),
    showBuildPlan: vi.fn<PlanForYouHooks['showBuildPlan']>(),
  };
  const view = new PlanForYouBand(root, hooks);
  let margoBusy = false;
  let notStarted = 0;
  const update = (rows: readonly (OwnerPlanRow | OwnerPrRow)[], extra: Partial<PlanForYouInput> = {}): void => {
    view.update({ planId: PANTRY, planName: 'Pantry Pal', known: true, rows, buildOthers: 0, margoBusy, notStarted: () => notStarted, ...extra });
  };
  const row = (kind: string): HTMLElement | null => root.querySelector<HTMLElement>(`.plan-fy__row[data-kind="${kind}"]`);
  const act = (kind: string): HTMLButtonElement => row(kind)!.querySelector<HTMLButtonElement>('.plan-fy__act')!;
  return {
    root, view, hooks, lent, update, row, act,
    setLend: (value: boolean) => { lends = value; },
    setMargoBusy: (value: boolean) => { margoBusy = value; },
    setNotStarted: (value: number) => { notStarted = value; },
    said: (): string => root.querySelector('.plan-fy__said')!.textContent ?? '',
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
  document.body.replaceChildren();
  document.documentElement.style.removeProperty('--plan-fy-h');
});

describe('FOR YOU on PLAN: the band', () => {
  it('a no-checks ready row leaves the band when its proof lapses, on the band\'s own clock, with no new snapshot', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-19T10:00:00.000Z'));
    try {
      const h = band();
      const lapsing: OwnerPrRow = { ...prRow(), pr: { ...prRow().pr, noChecks: { testRun: 'not-run', validUntil: '2026-12-19T10:01:00.000Z' } } };
      h.update([lapsing]);
      expect(h.row('pr')).not.toBeNull();
      vi.advanceTimersByTime(60_000); // at validUntil: still shown
      expect(h.row('pr')).not.toBeNull();
      vi.advanceTimersByTime(30_000);
      expect(h.row('pr')).toBeNull();
      expect(h.root.dataset['state']).toBe('clear');
    } finally {
      vi.useRealTimers();
    }
  });

  it('is not drawn before BUILD\'s rows are known; then a labelled region with the pill, the headline, one row per thing and the link to the rest of BUILD', () => {
    const h = band();
    h.update(ownerPlanRows([pantry()]), { known: false });
    expect(h.root.hidden).toBe(true);
    h.update([...ownerPlanRows([pantry()]), prRow()], { buildOthers: 2 });
    expect([h.root.hidden, h.root.getAttribute('role'), h.root.getAttribute('aria-labelledby')]).toEqual([false, 'region', 'plan-fy-headline']);
    expect([h.root.dataset['state'], h.root.dataset['count'], h.root.querySelector('.plan-fy__pill')?.textContent]).toEqual(['question', '3', 'FOR YOU']);
    expect(h.root.querySelector('#plan-fy-headline')?.textContent).toBe('3 things wait on you in Pantry Pal');
    expect(h.root.querySelector('.plan-fy__more')?.textContent).toBe('· 2 more wait on you in BUILD ›');
    const rows = [...h.root.querySelectorAll<HTMLElement>('.plan-fy__row')];
    expect(rows.map((row) => [row.dataset['kind'], row.dataset['tone'], row.querySelector('.plan-fy__kind')?.textContent, row.querySelectorAll('.plan-fy__act').length])).toEqual([
      ['board', 'question', 'Decision board', 1], ['questions', 'question', 'Questions', 1], ['pr', 'ready', 'Merge', 1],
    ]);
    // The sentence and the words after it are joined by a colon drawn by
    // the stylesheet (none on a phone, which hides the words): never after
    // a question mark.
    expect(rows.map((row) => [row.querySelector('.plan-fy__title')?.textContent, row.querySelector<HTMLElement>('.plan-fy__title')!.dataset['join']])).toEqual([
      ['Choose an option on Pantry Pal: How should the pantry look?', ''],
      ['Margo has 1 more question on Pantry Pal', 'colon'],
      ['Shared list is ready to merge', 'colon'],
    ]);
    // A ready pull request opens on its host, never merged here.
    const open = h.act('pr') as unknown as HTMLAnchorElement;
    expect([open.tagName, open.href, open.target, open.getAttribute('aria-label')]).toEqual(['A', 'https://github.com/acme/pantry-pal/pull/7', '_blank', 'Open PR ↗']);
    // Only a ready step left: the pill turns green.
    h.update([prRow()]);
    expect([h.root.dataset['state'], h.root.querySelector<HTMLElement>('.plan-fy__pill')!.dataset['tone']]).toEqual(['ready', 'ready']);
    // Nothing: one dashed line, the rest of BUILD as a quiet link.
    h.update([], { buildOthers: 2 });
    expect([h.root.dataset['state'], h.root.querySelectorAll('.plan-fy__row').length, h.root.querySelector('.plan-fy__more')?.textContent]).toEqual(['clear', 0, '· 2 in BUILD ›']);
  });

  it('says a change of the count once, never on the first draw or a plan switch, and keeps each row\'s button in place through a redraw', () => {
    const h = band();
    h.update(ownerPlanRows([pantry()]));
    expect(h.said()).toBe('');
    const button = h.act('questions');
    button.focus();
    h.update(ownerPlanRows([pantry()]));
    expect([h.said(), h.act('questions') === button, document.activeElement === button]).toEqual(['', true, true]);
    h.update(ownerPlanRows([pantry({ boards: [] })]));
    expect(h.said()).toBe('1 thing waits on you in Pantry Pal.');
    expect(document.activeElement).toBe(button);
    h.update(ownerPlanRows([pantry({ boards: [], openQuestions: 0 })]));
    expect(h.said()).toBe('Nothing waits on you in Pantry Pal.');
    // The focus on a row that went stays in the band.
    expect(document.activeElement).toBe(h.root.querySelector('#plan-fy-headline'));
    const before = h.said();
    h.update(ownerPlanRows([{ ...pantry(), id: 'plan-0000000000b2', name: 'Invoice export' }]).map((row) => ({ ...row })), { planId: 'plan-0000000000b2', planName: 'Invoice export' });
    expect(h.said()).toBe(before);
  });

  it('opens a board under its row at the band\'s width; Escape in it, or its button again, folds it with the focus back on the button', () => {
    const h = band();
    h.update(ownerPlanRows([pantry()]));
    const review = h.act('board');
    expect([review.getAttribute('aria-expanded'), review.getAttribute('aria-controls')]).toEqual(['false', 'plan-fy-open-board']);
    review.click();
    expect(h.hooks.mountBoard).toHaveBeenCalledWith(expect.any(HTMLElement), 'layout');
    const panel = h.root.querySelector<HTMLElement>('#plan-fy-open-board')!;
    expect([panel.previousElementSibling === h.row('board'), review.getAttribute('aria-expanded'), review.getAttribute('aria-label')]).toEqual([true, 'true', 'Hide the board']);
    expect(h.hooks.openDeck).not.toHaveBeenCalled();
    const choose = panel.querySelector<HTMLButtonElement>('button')!;
    choose.focus();
    choose.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    expect([h.root.querySelector('#plan-fy-open-board'), document.activeElement === review, review.getAttribute('aria-label')]).toEqual([null, true, 'Review the board']);
    review.click();
    review.click();
    expect([h.root.querySelector('#plan-fy-open-board'), document.activeElement === review]).toEqual([null, true]);
    // An Escape a control inside kept for itself does not fold it.
    review.click();
    const inner = h.root.querySelector<HTMLButtonElement>('#plan-fy-open-board button')!;
    inner.addEventListener('keydown', (event) => event.preventDefault());
    inner.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    expect(h.root.querySelector('#plan-fy-open-board')).not.toBeNull();
  });

  it('lends the build plan under its row with "See the whole build plan", and takes it back when folded', () => {
    const h = band();
    h.update(readyBuild());
    h.act('build').click();
    const panel = h.root.querySelector<HTMLElement>('#plan-fy-open-build')!;
    expect(h.lent).toEqual([panel.querySelector('.plan-fy__build')]);
    expect(panel.querySelector('.plan-fy__build button')?.textContent).toBe('Approve');
    panel.querySelector<HTMLButtonElement>('.plan-fy__whole')!.click();
    expect([h.lent.at(-1), h.hooks.showBuildPlan.mock.calls, h.root.querySelector('#plan-fy-open-build')]).toEqual([null, [[false]], null]);
    // No build plan drawn yet: it says so instead of an empty box.
    const none = band({ lend: false });
    none.update(readyBuild());
    none.act('build').click();
    expect(none.root.querySelector('#plan-fy-open-build .plan-fy__reading')?.textContent).toBe('The build plan is not drawn yet.');
    // Drawn by the next read: lent then, once.
    none.setLend(true);
    none.update(readyBuild());
    expect([none.root.querySelector('#plan-fy-open-build .plan-fy__reading'), none.root.querySelector('#plan-fy-open-build .plan-fy__build button')?.textContent]).toEqual([null, 'Approve']);
    const calls = none.lent.length;
    none.update(readyBuild());
    expect(none.lent.length).toBe(calls);
  });

  it('opens the first row of a kind as its button does, and says when none is on the band', () => {
    const h = band();
    h.update(ownerPlanRows([pantry()]));
    expect([h.view.openKind(['build', 'repository']), h.lent]).toEqual([false, []]);
    h.update(readyBuild());
    expect(h.view.openKind(['build', 'repository'])).toBe(true);
    const panel = h.root.querySelector<HTMLElement>('#plan-fy-open-build')!;
    expect([h.lent, h.act('build').getAttribute('aria-expanded')]).toEqual([[panel.querySelector('.plan-fy__build')], 'true']);
    // Asked again, it stays open.
    expect([h.view.openKind(['build']), h.root.querySelector('#plan-fy-open-build')]).toEqual([true, panel]);
  });

  it('sends the questions to the deck, and the focus back to their button when it closes', () => {
    const h = band();
    h.update(ownerPlanRows([pantry()]));
    const answer = h.act('questions');
    answer.click();
    expect(h.hooks.openDeck).toHaveBeenCalledWith(null);
    expect(h.view.deckClosed()).toBe(answer);
    // Nothing opened it: no place to go back to.
    expect(h.view.deckClosed()).toBeNull();
  });

  it('on a phone opens a board in the deck, full screen, and the build plan at its chapter', () => {
    const h = band({ phone: true });
    h.update(ownerPlanRows([pantry()]));
    h.act('board').click();
    expect([h.hooks.openDeck.mock.calls, h.hooks.mountBoard.mock.calls.length, h.root.querySelector('.plan-fy__open')]).toEqual([[['layout']], 0, null]);
    // The short words show there; the button's name stays whole.
    expect([h.act('board').querySelector('.plan-fy__short-words')?.textContent, h.act('board').getAttribute('aria-label')]).toEqual(['Review', 'Review the board']);
    h.update(readyBuild());
    h.act('build').click();
    expect([h.hooks.showBuildPlan.mock.calls, h.lent]).toEqual([[[true]], []]);
  });
});

describe('FOR YOU on PLAN: BUILD\'s window of six rows (owner ruling 2026-12-19)', () => {
  const shown = (h: ReturnType<typeof band>): readonly (string | undefined)[] =>
    [...h.root.querySelectorAll<HTMLElement>('.plan-fy__row')].map((row) => row.dataset['actionId']);
  const more = (h: ReturnType<typeof band>): HTMLButtonElement | null => {
    const button = h.root.querySelector<HTMLButtonElement>('button.board-band__more');
    return button === null || button.hidden ? null : button;
  };
  const headline = (h: ReturnType<typeof band>): string | null | undefined => h.root.querySelector('#plan-fy-headline')?.textContent;

  it('shows the first six rows and BUILD\'s button for the rest; one click shows every row, and they stay shown; the headline counts every row', () => {
    const h = band();
    h.update([...prRows(6), ...readyBuild()]);
    expect([shown(h), more(h)?.textContent, more(h)?.getAttribute('aria-expanded'), headline(h), h.view.count()]).toEqual([
      ['owner-pr:j1', 'owner-pr:j2', 'owner-pr:j3', 'owner-pr:j4', 'owner-pr:j5', 'owner-pr:j6'],
      '+1 older pending', 'false', '7 things wait on you in Pantry Pal', 7,
    ]);
    more(h)!.click();
    expect([shown(h).length, more(h), h.row('build') !== null]).toEqual([7, null, true]);
    // The focus goes on to the first row the click showed.
    expect(document.activeElement).toBe(h.act('build'));
    // Shown stays shown, as on BUILD: an eighth row comes in shown too.
    h.update([...prRows(7), ...readyBuild()]);
    expect([shown(h).length, more(h), headline(h)]).toEqual([8, null, '8 things wait on you in Pantry Pal']);
  });

  it('keeps an answer given here after what still waits, behind "+N answered" past the six, as BUILD keeps its answered rows', () => {
    const h = band();
    h.update([...prRows(6), ...readyBuild()]);
    expect(h.view.answeredLine((line) => line.kind === 'build', { who: 'GC', words: 'GC hands 5 heists to the minions.', handed: ['a'], at: 't' })).toBe(true);
    expect([shown(h).length, h.row('answered'), more(h)?.textContent, headline(h)]).toEqual([6, null, '+1 answered', '6 things wait on you in Pantry Pal']);
    // Its words are heard from the button that holds it.
    expect(document.activeElement).toBe(more(h));
    h.update([...prRows(7), ...readyBuild()]);
    expect([shown(h).length, more(h)?.textContent]).toEqual([6, '+1 older pending · +1 answered']);
    more(h)!.click();
    expect([shown(h).length, h.row('answered')?.querySelector('.plan-fy__title')?.textContent]).toEqual([8, 'GC hands 5 heists to the minions.']);
  });

  it('opens the window first for a row behind it, as BUILD does for a row an action reaches (BUILD\'s "Open the build plan" or a card\'s link on the seventh row)', () => {
    const h = band();
    h.update([...prRows(6), ...readyBuild()]);
    expect(h.row('build')).toBeNull();
    expect(h.view.openKind(['build', 'repository'])).toBe(true);
    expect([shown(h).length, more(h), h.act('build').getAttribute('aria-expanded'), h.root.querySelector('#plan-fy-open-build') !== null]).toEqual([7, null, 'true', true]);

    // On a phone the build plan opens at its chapter; its row shows too.
    const phone = band({ phone: true });
    phone.update([...prRows(6), ...readyBuild()]);
    expect(phone.view.openKind(['build', 'repository'])).toBe(true);
    expect([shown(phone).length, more(phone), phone.hooks.showBuildPlan.mock.calls]).toEqual([7, null, [[true]]]);

    // An answer open under its row stays in view when newer rows push the
    // row past six: the window opens.
    const open = band();
    open.update([...prRows(5), ...readyBuild()]);
    open.act('build').click();
    open.update([...prRows(6), ...readyBuild()]);
    expect([shown(open).length, more(open), open.root.querySelector('#plan-fy-open-build')?.previousElementSibling === open.row('build')]).toEqual([7, null, true]);

    const b = band();
    // The board, then the questions, after six newer pull requests.
    b.update([...prRows(6), ...ownerPlanRows([pantry()])]);
    expect([shown(b).length, b.row('board'), more(b)?.textContent]).toEqual([6, null, '+2 older pending']);
    // A card's link opens the deck at the card; its row is shown under it.
    expect(b.view.revealCard('no-such-card')).toBe(false);
    expect(b.view.revealCard('layout')).toBe(true);
    expect([shown(b).length, more(b), b.act('board').getAttribute('aria-expanded'), b.root.querySelector('#plan-fy-open-board')]).toEqual([8, null, 'false', null]);
  });
});

describe('FOR YOU on PLAN: an answer given here', () => {
  it('turns its row yellow with who is on it, stops counting it, and takes the focus the answer had; it goes once GC has taken it on', () => {
    const h = band();
    h.update(readyBuild());
    h.act('build').click();
    h.root.querySelector<HTMLButtonElement>('#plan-fy-open-build button:not(.plan-fy__whole)')!.focus();
    const yellow = h.view.answeredLine((line) => line.kind === 'build', { who: 'GC', words: 'GC hands 5 heists to the minions.', handed: ['a', 'b'], at: 't' });
    expect(yellow).toBe(true);
    const row = h.row('answered')!;
    expect([row.dataset['tone'], row.querySelector('.plan-fy__title')?.textContent, row.querySelector('.plan-fy__on')?.textContent, row.querySelector('.plan-fy__act')]).toEqual([
      'answered', 'GC hands 5 heists to the minions.', 'GC is on it', null,
    ]);
    expect([h.view.count(), h.root.dataset['state'], h.root.querySelector('#plan-fy-headline')?.textContent]).toEqual([0, 'answered', 'Nothing else waits on you in Pantry Pal']);
    expect([h.lent.at(-1), document.activeElement]).toEqual([null, row]);
    expect([...h.view.answeredIds()]).toHaveLength(1);
    // The snapshot no longer lists it, but no minion has started: it stays.
    h.setNotStarted(2);
    h.update([]);
    expect(h.row('answered')).not.toBeNull();
    // Both started: GC has handed it over, the row goes.
    h.setNotStarted(0);
    h.update([]);
    expect([h.row('answered'), h.root.dataset['state']]).toEqual([null, 'clear']);
  });

  it('says a deck sitting with answers as Margo\'s, yellow while her turn reads them', () => {
    const h = band();
    h.update(ownerPlanRows([pantry({ boards: [] })]));
    h.setMargoBusy(true);
    h.view.deckAnswered(2, true, PANTRY);
    const row = h.row('answered')!;
    expect([row.querySelector('.plan-fy__title')?.textContent, row.querySelector('.plan-fy__on')?.textContent, row.dataset['actionId']]).toEqual([
      'You answered 2 cards. Margo reads your answers next.', 'Margo is on it', h.root.querySelector<HTMLElement>('.plan-fy__row')!.dataset['actionId'],
    ]);
    h.update([]);
    expect(h.row('answered')).not.toBeNull();
    h.setMargoBusy(false);
    h.update([]);
    expect(h.row('answered')).toBeNull();
    // Cards still wait after the sitting: its own row, beside the questions'.
    h.update(ownerPlanRows([pantry({ boards: [] })]));
    h.setMargoBusy(true);
    h.view.deckAnswered(1, false, PANTRY);
    expect([h.row('questions') !== null, h.row('answered')?.dataset['actionId']]).toEqual([true, `deck:${PANTRY}`]);
    // None answered: nothing to say.
    const quiet = band();
    quiet.update(ownerPlanRows([pantry({ boards: [] })]));
    quiet.view.deckAnswered(0, true, PANTRY);
    expect(quiet.row('answered')).toBeNull();
  });

  it('gives way when BUILD lists the row afresh, and forgets every answer on a plan switch', () => {
    const h = band();
    h.setMargoBusy(true);
    h.update(ownerPlanRows([pantry({ boards: [] })]));
    h.view.deckAnswered(2, true, PANTRY);
    // A new card: the questions row comes back with a new time.
    h.update(ownerPlanRows([pantry({ boards: [], oldestWaitingAt: '2026-12-19T10:05:00.000Z' })]));
    expect([h.row('answered'), h.row('questions') !== null]).toEqual([null, true]);
    h.view.deckAnswered(1, true, PANTRY);
    h.update([], { planId: 'plan-0000000000b2', planName: 'Invoice export' });
    expect(h.view.answeredIds().size).toBe(0);
  });
});

describe('FOR YOU on PLAN: a draft agreed in the open panel (#808 A5)', () => {
  const summary = { total: 5, merged: 0, ready: 0, failed: 0, held: 0, started: false, unreadable: false };
  /** GC's rows before the press: the draft to agree, under a newer pull request. */
  const toAgree = (): readonly OwnerPlanRow[] =>
    ownerPlanRows([pantry({ shape: 'drafting', openQuestions: 0, boards: [], build: { ...summary, approvable: false, agreeable: true } })]);
  /** After it: the build plan to approve, newer than the pull request. */
  const toApprove = (): readonly OwnerPlanRow[] =>
    ownerPlanRows([pantry({ blueprintRevision: 4, openQuestions: 0, boards: [], updatedAt: '2026-12-19T10:30:00.000Z', build: { ...summary, approvable: true, agreeable: false } })]);

  it('keeps the build plan open under the build plan\'s row when the Blueprint\'s row goes, Approve keeping the focus, nothing folded', () => {
    const h = band();
    h.update([prRow(), ...toAgree()]);
    h.act('agree').click();
    const panel = h.root.querySelector<HTMLElement>('#plan-fy-open-agree')!;
    const approve = panel.querySelector<HTMLButtonElement>('.plan-fy__build button')!;
    expect(approve.textContent).toBe('Approve');
    // Agreed in the panel: the waves' Approve, live, has the focus.
    approve.focus();
    const lends = h.lent.length;
    h.update([...toApprove(), prRow()]);
    expect([h.row('agree'), panel.isConnected, panel.id, panel.dataset['kind'], h.row('build')?.nextElementSibling === panel]).toEqual([null, true, 'plan-fy-open-build', 'build', true]);
    // Not folded: the build plan was not given back, and no new one lent.
    expect(h.lent.length).toBe(lends);
    expect(document.activeElement).toBe(approve);
    expect([h.act('build').getAttribute('aria-expanded'), h.act('build').getAttribute('aria-controls'), h.act('build').getAttribute('aria-label')]).toEqual(['true', 'plan-fy-open-build', 'Hide the build plan']);
    // Its button folds it as any open build plan's does.
    h.act('build').click();
    expect([panel.isConnected, h.lent.at(-1)]).toEqual([false, null]);
  });

  it('folds as before when the Blueprint\'s row goes with no build plan to approve after it', () => {
    const h = band();
    h.update(toAgree());
    h.act('agree').click();
    const panel = h.root.querySelector<HTMLElement>('#plan-fy-open-agree')!;
    panel.querySelector<HTMLButtonElement>('.plan-fy__build button')!.focus();
    h.update([prRow()]);
    expect([panel.isConnected, h.lent.at(-1), document.activeElement?.id]).toEqual([false, null, 'plan-fy-headline']);
  });
});
