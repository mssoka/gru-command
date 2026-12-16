// @vitest-environment happy-dom

/**
 * The PLANS band and FOR YOU's plan row (#693 phase 2): after FOR YOU, up
 * to five plans with the stage each is at and "All plans"; hidden with no
 * plan, and saying so when the server could not read them. Waiting cards
 * raise ONE FOR YOU row per plan, never one per card, whose "Open the
 * deck" opens the plan's deck in the Plan room; it rings no bell and goes
 * when the last card is answered.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { BoardSnapshot, PlanBoardView } from '../lib/board-protocol.js';
import { BoardView } from './board.js';

function mountBoardDom(): void {
  document.body.innerHTML = `
    <div id="command-health" hidden>
      <span id="command-health-summary"></span>
      <span id="command-health-parts"></span>
      <span id="board-decisions"></span>
      <span id="board-wakes" hidden></span>
    </div>
    <div id="board-kpis" hidden></div>
    <nav id="board-nav" hidden></nav>
    <section id="board-owner" hidden></section>
    <div id="board-jobs"></div>
    <div id="board-agents"></div>
    <section id="board-repos" data-rail-panel="agents"></section>
    <span id="rail-agents-count">0</span>
    <button id="notification-bell"><span id="notification-badge">0</span></button>
    <div id="notification-panel"><div id="notification-list"></div></div>
  `;
}

const minutesAgo = (minutes: number): string => new Date(Date.now() - minutes * 60_000).toISOString();

function plan(id: string, overrides: Partial<PlanBoardView> = {}): PlanBoardView {
  return {
    id,
    name: `Plan ${id}`,
    shape: 'drafting',
    openQuestions: 0,
    oldestWaitingAt: null,
    updatedAt: minutesAgo(30),
    ...overrides,
  };
}

function snapshot(plans?: readonly PlanBoardView[] | null): BoardSnapshot {
  return {
    repos: [],
    agents: [],
    notifications: [],
    decisions: {
      enabled: false,
      status: 'disabled',
      reason: 'disabled',
      model: '~typesafe/jev-latest',
      endpoint: 'https://openrouter.ai/api/alpha/decisions',
      credentialPresent: false,
      credentialSource: 'none',
      checkedAt: null,
      incarnation: 'board-plans-test',
      generation: 0,
    },
    unackedActionRequired: 0,
    unackedNeedsOwner: 0,
    wakes: { count: 0, lastAt: null },
    ownerPrs: [],
    ...(plans === undefined ? {} : { plans }),
  };
}

const band = (): HTMLElement => document.getElementById('board-plans')!;
const rows = (): HTMLElement[] => [...band().querySelectorAll<HTMLElement>('.board-plan')];
const stages = (row: HTMLElement): string[] =>
  [...row.querySelectorAll<HTMLElement>('.board-plan__stage')].map((chip) => `${chip.dataset.step}:${chip.className.match(/board-plan__stage--(\w+)/u)?.[1]}:${chip.textContent}`);

describe('the PLANS band', () => {
  beforeEach(mountBoardDom);

  it('sits right after FOR YOU with five plans and their stages, waiting ones first, then "All plans"', () => {
    const view = new BoardView(() => {});
    view.render(snapshot([
      plan('quiet-1', { name: 'Garden planner', updatedAt: minutesAgo(5) }),
      plan('agreed', { name: 'Invoice export', shape: 'agreed', updatedAt: minutesAgo(6) }),
      plan('pantry', { name: 'Pantry Pal', openQuestions: 4, oldestWaitingAt: minutesAgo(40), updatedAt: minutesAgo(40) }),
      plan('phase-one', { name: 'Old notes', shape: null, updatedAt: minutesAgo(7) }),
      plan('quiet-2', { updatedAt: minutesAgo(8) }),
      plan('quiet-3', { updatedAt: minutesAgo(9) }),
      plan('quiet-4', { updatedAt: minutesAgo(10) }),
    ]));
    expect(band().previousElementSibling?.id).toBe('board-owner');
    expect(band().hidden).toBe(false);
    expect(band().getAttribute('aria-labelledby')).toBe('board-plans-head');
    expect(document.getElementById('board-plans-head')?.textContent).toBe('PLANS7 in planning');
    expect(rows().map((row) => row.dataset.planId)).toEqual(['pantry', 'quiet-1', 'agreed', 'phase-one', 'quiet-2']);
    const [pantry, garden, invoice, notes] = rows();
    // Decide: Shape passed, the cards that wait in coral, Build plan ahead.
    expect(pantry?.dataset.stage).toBe('decide');
    expect(stages(pantry!)).toEqual(['shape:done:Shape ✓, done', 'decide:now:Decide · 4, 4 questions for you', 'build:next:Build plan']);
    expect(pantry?.querySelector('[aria-current="step"]')?.getAttribute('data-step')).toBe('decide');
    expect(pantry?.querySelector('.board-plan__tick')?.getAttribute('aria-hidden')).toBe('true');
    expect(stages(garden!)).toEqual(['shape:now:Shape', 'decide:next:Decide', 'build:next:Build plan']);
    expect(stages(invoice!)).toEqual(['shape:done:Shape ✓, done', 'decide:done:Decide ✓, done', 'build:now:Build plan']);
    // A phase-1 plan has no shape: Shape or Decide, never Build plan.
    expect(notes?.dataset.stage).toBe('shape');
    // The name opens the plan in the Plan room; the list is named for it.
    const link = pantry?.querySelector<HTMLAnchorElement>('a.board-plan__name');
    expect(link?.textContent).toBe('Pantry Pal');
    expect(link?.getAttribute('href')).toBe('/plan/pantry');
    expect(pantry?.querySelector('ol')?.getAttribute('aria-label')).toBe('Where Pantry Pal stands');
    const all = band().querySelector<HTMLAnchorElement>('.board-plans__all');
    expect(all?.textContent).toBe('All plans');
    expect(all?.getAttribute('href')).toBe('/plan');
    expect(band().querySelector('.board-plans__more')?.textContent).toBe('+2 more');
  });

  it('is hidden with no plan and when the server sends no plans block, and says so when it could not read them', () => {
    const view = new BoardView(() => {});
    view.render(snapshot([plan('one', { name: 'Pantry Pal' })]));
    expect(band().hidden).toBe(false);
    expect(band().querySelector('.board-plans__more')).toBeNull();
    view.render(snapshot([]));
    expect(band().hidden).toBe(true);
    expect(band().childElementCount).toBe(0);
    // A server from before the band sends no block: no band.
    view.render(snapshot());
    expect(band().hidden).toBe(true);
    // A server that could not read the plans: never a calm "no plans".
    view.render(snapshot(null));
    expect(band().hidden).toBe(false);
    expect(band().dataset.state).toBe('unreadable');
    const line = band().querySelector<HTMLElement>('.board-plans__unreadable');
    expect(line?.getAttribute('role')).toBe('status');
    expect(line?.textContent).toBe('The plans could not be read, so questions from Margo may be waiting. Open them in the Plan room.All plans');
    expect(line?.querySelector('a')?.getAttribute('href')).toBe('/plan');
    expect(rows()).toHaveLength(0);
    view.render(snapshot([plan('one')]));
    expect(band().dataset.state).toBe('listed');
  });

  it('keeps the focus on the plan it was on when a push redraws the band', () => {
    const view = new BoardView(() => {});
    const board = snapshot([plan('a', { name: 'Alpha' }), plan('b', { name: 'Beta', updatedAt: minutesAgo(50) })]);
    view.render(board);
    rows()[1]?.querySelector<HTMLAnchorElement>('a')?.focus();
    view.render({ ...board, plans: [plan('b', { name: 'Beta', updatedAt: minutesAgo(50) }), plan('a', { name: 'Alpha' }), plan('c')] });
    expect(document.activeElement?.textContent).toBe('Beta');
  });
});

describe('FOR YOU plan rows', () => {
  beforeEach(mountBoardDom);

  it('raises one row per plan whose cards wait — never one per card — that opens its deck, counts once, and rings no bell', () => {
    const view = new BoardView(() => {});
    const toast = vi.fn();
    view.setToastHandler(toast);
    const pantry = plan('plan-pantry', { name: 'Pantry Pal', openQuestions: 4, oldestWaitingAt: minutesAgo(12) });
    view.render(snapshot([pantry, plan('plan-quiet', { name: 'Garden planner' })]));
    const owner = document.getElementById('board-owner')!;
    const planRows = [...owner.querySelectorAll<HTMLElement>('.board-owner__row--plan')];
    expect(planRows).toHaveLength(1);
    const row = planRows[0]!;
    expect(row.dataset.planId).toBe('plan-pantry');
    expect(row.querySelector('.board-owner__plan-headline')?.textContent).toBe('Margo has 4 questions on Pantry Pal');
    expect(row.querySelector('.board-owner__plan-when')?.textContent).toBe('waiting 12m');
    expect(row.querySelector('.board-owner__plan-consequence')?.textContent).toBe(
      "Planning carries on with Margo's picks. The build plan waits for your answers.",
    );
    const open = row.querySelector<HTMLAnchorElement>('a.board-owner__plan-open');
    expect(open?.textContent).toBe('Open the deck');
    expect(open?.getAttribute('href')).toBe('/plan/plan-pantry?deck=1');
    expect(open?.dataset.actionId).toBe('owner-plan:plan-pantry');
    // Counted once, as a question for the owner.
    expect(owner.querySelector('.board-band__count-num')?.textContent).toBe('1');
    expect(owner.querySelector('.board-owner__headline')?.textContent).toBe('1 thing needs you');
    expect(owner.dataset.attention).toBe('question');
    // The bell lists the same row, and nothing rings: it is no notification.
    const bell = [...document.querySelectorAll<HTMLElement>('#notification-list .board-owner__row--plan')];
    expect(bell).toHaveLength(1);
    expect(bell[0]?.querySelector('a')?.getAttribute('href')).toBe('/plan/plan-pantry?deck=1');
    expect(bell[0]?.querySelector('a')?.dataset.actionId).toBeUndefined();
    expect(document.getElementById('notification-badge')?.textContent).toBe('0');
    expect(toast).not.toHaveBeenCalled();

    // A card more stays one row; the last card answered takes it away.
    view.render(snapshot([{ ...pantry, openQuestions: 5 }]));
    expect(owner.querySelectorAll('.board-owner__row--plan')).toHaveLength(1);
    expect(owner.querySelector('.board-owner__plan-headline')?.textContent).toBe('Margo has 5 questions on Pantry Pal');
    view.render(snapshot([{ ...pantry, openQuestions: 1 }]));
    expect(owner.querySelector('.board-owner__plan-headline')?.textContent).toBe('Margo has 1 question on Pantry Pal');
    view.render(snapshot([{ ...pantry, openQuestions: 0, oldestWaitingAt: null }]));
    expect(owner.querySelectorAll('.board-owner__row--plan')).toHaveLength(0);
    expect(owner.dataset.attention).toBe('clear');
    expect(document.querySelectorAll('#notification-list .board-owner__row--plan')).toHaveLength(0);
    expect(rows()[0]?.dataset.stage).toBe('shape');
  });

  it('raises a row for each plan with cards waiting, the newest wait first', () => {
    const view = new BoardView(() => {});
    view.render(snapshot([
      plan('older', { name: 'Older', openQuestions: 2, oldestWaitingAt: minutesAgo(90) }),
      plan('newer', { name: 'Newer', openQuestions: 1, oldestWaitingAt: minutesAgo(3) }),
    ]));
    expect([...document.querySelectorAll<HTMLElement>('#board-owner .board-owner__row--plan')].map((row) => row.dataset.planId)).toEqual(['newer', 'older']);
    expect(document.querySelector('#board-owner .board-band__count-num')?.textContent).toBe('2');
  });
});
