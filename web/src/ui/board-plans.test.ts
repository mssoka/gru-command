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
import { isValidSnapshot, type BoardSnapshot, type PlanBoardView } from '../lib/board-protocol.js';
import type { PlanBlueprintJson, PlanViewJson, PlanViewQuestionJson } from '../lib/plan-client.js';
import { BoardView } from './board.js';
import { mountPlanStageStrip } from './plan-stage-strip.js';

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
    <section id="board-repos" data-rail-panel="agents"></section><section id="board-break-room" data-rail-panel="agents"></section>
    <span id="rail-agents-count">0</span>
    <button id="notification-bell"><span id="notification-badge">0</span></button>
    <div id="notification-panel"><div id="notification-list"></div></div>
  `;
}

const minutesAgo = (minutes: number): string => new Date(Date.now() - minutes * 60_000).toISOString();
/** One fixed observation time for the PR cards: equal timestamps make the
 * owner band's tie-break (actionId) deterministic. */
const CHECKED_AT = '2026-01-01T00:00:00.000Z';

function plan(id: string, overrides: Partial<PlanBoardView> = {}): PlanBoardView {
  return {
    id,
    name: `Plan ${id}`,
    blueprintRevision: 1,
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
  [...row.querySelectorAll<HTMLElement>('.board-plan__stage')].map((chip) => `${chip.dataset.step}:${chip.dataset.state}:${chip.dataset.tone}:${chip.textContent}`);
/** What a screen reader hears of an element: its text, without what is
 * hidden from it. */
const heard = (node: Node): string => {
  if (node instanceof HTMLElement && node.getAttribute('aria-hidden') === 'true') return '';
  if (node.nodeType === Node.TEXT_NODE) return node.textContent ?? '';
  return [...node.childNodes].map(heard).join('');
};
const navIds = (): string[] => [...document.querySelectorAll<HTMLElement>('#board-nav .board-nav__link')].map((link) => link.dataset.nav ?? '');
/** The PLANS pill in the Empty row, or null. */
const pill = (): HTMLAnchorElement | null => document.querySelector<HTMLAnchorElement>('#board-jobs .board-folded #board-plans-folded');
const folded = (): string[] => [...document.querySelectorAll<HTMLElement>('#board-jobs .board-folded .board-folded__pill')].map((node) => node.dataset.section ?? '');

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
    expect(document.getElementById('board-plans-head')?.textContent).toBe('PLANS7 plans');
    expect(rows().map((row) => row.dataset.planId)).toEqual(['pantry', 'quiet-1', 'agreed', 'phase-one', 'quiet-2']);
    const [pantry, garden, invoice, notes] = rows();
    // Decide: Margo drafts on beside the cards that wait, in coral with
    // their count; Build plan ahead.
    expect(pantry?.dataset.stage).toBe('decide');
    expect(stages(pantry!)).toEqual(['shape:going:work:Shape, drafting', 'decide:now:alert:Decide · 4, 4 for you', 'build:next:dash:Build plan, not yet']);
    expect(pantry?.querySelector('[aria-current="step"]')?.getAttribute('data-step')).toBe('decide');
    // The count is seen, and heard once, in the step's words.
    const count = pantry?.querySelector<HTMLElement>('[data-step="decide"] .board-plan__mark');
    expect(count?.textContent).toBe(' · 4');
    expect(count?.getAttribute('aria-hidden')).toBe('true');
    expect(pantry?.querySelector('[data-step="decide"] .board-plan__sr')?.textContent).toBe(', 4 for you');
    expect(stages(garden!)).toEqual(['shape:now:work:Shape, drafting', 'decide:next:dash:Decide, none waiting', 'build:next:dash:Build plan, not yet']);
    // Agreed: Build plan is the stage, yellow and next up.
    expect(stages(invoice!)).toEqual(['shape:done:done:Shape ✓, agreed', 'decide:done:done:Decide ✓, none waiting', 'build:now:work:Build plan, next up']);
    expect(invoice?.querySelector('[data-step="shape"] .board-plan__mark')?.getAttribute('aria-hidden')).toBe('true');
    // A phase-1 plan has no shape: Shape or Decide, never Build plan.
    expect(notes?.dataset.stage).toBe('shape');
    // The chips carry no hover text: their words are in the chip.
    expect(band().querySelectorAll('[title]')).toHaveLength(0);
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

  it('says how far the build is: "Build plan · 2 of 8 merged", a green "1 ready for you to merge", a tick once all are merged (#693 phase 3)', () => {
    const view = new BoardView(() => {});
    const agreed = { shape: 'agreed', openQuestions: 0 } as const;
    const build = (overrides: Partial<NonNullable<PlanBoardView['build']>>): NonNullable<PlanBoardView['build']> => ({ total: 8, merged: 2, ready: 0, failed: 0, held: 0, started: true, unreadable: false, ...overrides });
    view.render(snapshot([
      plan('building', { name: 'Pantry Pal', ...agreed, build: build({ ready: 1 }), updatedAt: minutesAgo(1) }),
      plan('quiet', { name: 'Bakery', ...agreed, build: build({ merged: 3 }), updatedAt: minutesAgo(2) }),
      plan('done', { name: 'Physio', ...agreed, build: build({ merged: 8 }), updatedAt: minutesAgo(3) }),
      plan('approvable', { name: 'Garden', ...agreed, build: build({ merged: 0, started: false, approvable: true }), updatedAt: minutesAgo(4) }),
      plan('no-build', { name: 'Invoices', ...agreed, build: null, updatedAt: minutesAgo(5) }),
    ]));
    const row = (id: string): HTMLElement => rows().find((candidate) => candidate.dataset.planId === id)!;
    const buildChip = (id: string): string => stages(row(id)).find((chip) => chip.startsWith('build:'))!;
    expect(buildChip('building')).toBe('build:now:work:Build plan · 2 of 8 merged, 2 of 8 merged');
    // The mark is for the eye; a screen reader hears the words once.
    expect(heard(row('building').querySelector<HTMLElement>('[data-step="build"]')!)).toBe('Build plan, 2 of 8 merged');
    expect(row('building').querySelector('[data-step="build"] .board-plan__mark')?.getAttribute('aria-hidden')).toBe('true');
    expect(heard(row('building').querySelector<HTMLElement>('[data-step="decide"]')!)).toBe('Decide, none waiting');
    expect(row('building').querySelector('.board-plan__ready')?.textContent).toBe('1 ready for you to merge');
    expect(buildChip('quiet')).toBe('build:now:work:Build plan · 3 of 8 merged, 3 of 8 merged');
    expect(row('quiet').querySelector('.board-plan__ready')).toBeNull();
    expect(buildChip('done')).toBe('build:done:done:Build plan ✓, all 8 merged');
    expect(buildChip('approvable')).toBe('build:now:work:Build plan, ready for you');
    expect(buildChip('no-build')).toBe('build:now:work:Build plan, next up');
    expect(band().querySelectorAll('[title]')).toHaveLength(0);
    // The plans are counted as plans, built or not.
    expect(document.getElementById('board-plans-head')?.textContent).toBe('PLANS5 plans');
    // Heists that stopped or are held say so in coral beside the ready
    // count, seen and heard alike; a build with none says nothing.
    view.render(snapshot([
      plan('stuck', { name: 'Pantry Pal', ...agreed, build: build({ merged: 0, ready: 1, failed: 1, held: 2 }), updatedAt: minutesAgo(1) }),
      plan('held', { name: 'Bakery', ...agreed, build: build({ held: 1 }), updatedAt: minutesAgo(2) }),
      plan('fine', { name: 'Physio', ...agreed, build: build({}), updatedAt: minutesAgo(3) }),
    ]));
    const notes = (id: string): string[] => [...row(id).querySelectorAll('.board-plan__notes > .pp-chip')].map((chip) => `${chip.className.replace('pp-chip board-plan__', '')}:${heard(chip as HTMLElement)}`);
    expect(notes('stuck')).toEqual(['ready:1 ready for you to merge', 'stopped:1 stopped, 2 held']);
    expect(notes('held')).toEqual(['stopped:1 held']);
    expect(notes('fine')).toEqual([]);
    expect(document.getElementById('board-plans-head')?.textContent).toBe('PLANS3 plans');
    // A build GC can't read says so, seen and heard, and offers nothing.
    view.render(snapshot([plan('unreadable', { name: 'Ledger', ...agreed, build: build({ total: 0, merged: 0, started: false, unreadable: true }), updatedAt: minutesAgo(1) })]));
    expect(heard(row('unreadable').querySelector<HTMLElement>('[data-step="build"]')!)).toBe('Build plan, GC can\'t tell how it stands');
    expect(row('unreadable').querySelector('[data-step="build"] .board-plan__mark')?.textContent).toBe(' · GC can\'t tell how it stands');
    expect(row('unreadable').querySelector('.board-plan__ready')).toBeNull();
    expect(row('unreadable').querySelector('.board-plan__stopped')).toBeNull();
    expect(document.getElementById('board-plans-head')?.textContent).toBe('PLANS1 plan');
    expect(band().querySelectorAll('[title]')).toHaveLength(0);
  });

  it('names the plan on FOR YOU\'s pull request card, as the job row does, so two heists of one name are told apart (#693 phase 3)', () => {
    const view = new BoardView(() => {});
    const pr = (jobId: string, plan?: { readonly id: string; readonly name: string } | null): NonNullable<BoardSnapshot['ownerPrs']>[number] => ({
      id: `owner-pr:${jobId}`, jobId, jobTitle: 'Live updates', repo: 'pantry', prUrl: `https://github.com/acme/pantry/pull/${jobId.length}`,
      sha: 'aaaa1111bbbb2222', checkedAt: CHECKED_AT, provider: 'github', ...(plan === undefined ? {} : { plan }),
    });
    const prs = [pr('job-a-home', { id: 'plan-home', name: 'Pantry Pal' }), pr('job-b-work', { id: 'plan-work', name: 'Pantry Pal at work' }), pr('job-c-bare'), pr('job-d-null', null)];
    const sent = { ...snapshot([plan('plan-home', { name: 'Pantry Pal' }), plan('plan-work', { name: 'Pantry Pal at work' })]), ownerPrs: prs };
    expect(isValidSnapshot(sent)).toBe(true);
    view.render(sent);
    const cards = [...document.querySelectorAll<HTMLElement>('#board-owner .board-owner__row--pr')];
    expect(cards.map((card) => card.querySelector('.board-owner__title')?.textContent)).toEqual(Array(4).fill('🔀 Live updates'));
    const links = cards.map((card) => card.querySelector<HTMLAnchorElement>('.board-owner__plan'));
    expect(links.map((link) => link?.textContent ?? null)).toEqual(['📐 Pantry Pal', '📐 Pantry Pal at work', null, null]);
    expect(links.slice(0, 2).map((link) => link?.getAttribute('href'))).toEqual(['/plan/plan-home', '/plan/plan-work']);
    expect(links[0]?.title).toBe('A heist of Pantry Pal: open the plan');
    // The link keeps the focus across a push.
    links[1]!.focus();
    view.render(sent);
    expect(document.activeElement?.textContent).toBe('📐 Pantry Pal at work');
    // A plan with no id is refused, as on a job row.
    expect(isValidSnapshot({ ...sent, ownerPrs: [pr('job-bad', { id: ' ', name: 'Pantry Pal' })] })).toBe(false);
  });

  it('says "not started" until Margo draws a Blueprint', () => {
    const view = new BoardView(() => {});
    view.render(snapshot([plan('fresh', { name: 'Weekend trip', blueprintRevision: 0, shape: null })]));
    expect(stages(rows()[0]!)).toEqual(['shape:now:dash:Shape, not started', 'decide:next:dash:Decide, none waiting', 'build:next:dash:Build plan, not yet']);
  });

  it('draws a name stored with nothing visible as words, on the band and on FOR YOU, and the board still takes the snapshot', () => {
    const view = new BoardView(() => {});
    const board = snapshot([plan('blank', { name: '\u2060', openQuestions: 1, oldestWaitingAt: minutesAgo(2) })]);
    expect(isValidSnapshot(JSON.parse(JSON.stringify(board)))).toBe(true);
    view.render(board);
    const name = rows()[0]?.querySelector<HTMLAnchorElement>('a.board-plan__name');
    expect(name?.textContent).toBe('A plan with no name');
    expect(name?.classList.contains('board-plan__name--unnamed')).toBe(true);
    // Inside a sentence the words take no capital.
    expect(rows()[0]?.querySelector('ol')?.getAttribute('aria-label')).toBe('Where a plan with no name stands');
    expect(document.querySelector('#board-owner .board-owner__plan-headline')?.textContent).toBe('Margo has 1 question on a plan with no name');
    expect(document.querySelector<HTMLAnchorElement>('#board-owner a.board-owner__plan-open')?.title).toBe(
      'Opens a plan with no name in the Plan room with 1 question ready, one at a time',
    );
    view.render(snapshot([plan('named', { name: 'Pantry Pal' })]));
    expect(rows()[0]?.querySelector('a.board-plan__name')?.classList.contains('board-plan__name--unnamed')).toBe(false);
  });

  it('is hidden before the first snapshot', () => {
    new BoardView(() => {});
    expect(band().hidden).toBe(true);
    expect(band().previousElementSibling?.id).toBe('board-owner');
  });

  it('has a PLANS shortcut between FOR YOU and IN FLIGHT while the band shows, and to the Empty row\'s pill with no open plan', () => {
    const view = new BoardView(() => {});
    view.render(snapshot([plan('a'), plan('b'), plan('c')]));
    expect(navIds()).toEqual(['for-you', 'plans', 'in-flight', 'pipeline', 'for-gru', 'settled', 'cold']);
    const link = document.querySelector<HTMLAnchorElement>('#board-nav .board-nav__link[data-nav="plans"]');
    expect(link?.getAttribute('href')).toBe('#board-plans');
    expect(link?.textContent).toBe('Plans3');
    expect(link?.title).toBe('Plans: 3 — jump to section');
    view.render(snapshot(null));
    const unknown = document.querySelector<HTMLAnchorElement>('#board-nav .board-nav__link[data-nav="plans"]');
    expect(unknown?.textContent).toBe('Plans—');
    expect(unknown?.title).toBe('Plans: the plans could not be read — jump to section');
    view.render(snapshot([]));
    expect(navIds()).toEqual(['for-you', 'plans', 'in-flight', 'pipeline', 'for-gru', 'settled', 'cold']);
    const empty = document.querySelector<HTMLAnchorElement>('#board-nav .board-nav__link[data-nav="plans"]');
    expect(empty?.getAttribute('href')).toBe('#board-plans-folded');
    expect(empty?.textContent).toBe('Plans0');
    expect(empty?.title).toBe('Plans: 0 — jump to section');
    expect(document.getElementById('board-plans-folded')).not.toBeNull();
    view.render(snapshot());
    expect(navIds()).not.toContain('plans');
    // Every plan in planning counts, not only the five the band shows.
    view.render(snapshot(['a', 'b', 'c', 'd', 'e', 'f', 'g'].map((id) => plan(id))));
    expect(document.querySelector('#board-nav .board-nav__link[data-nav="plans"]')?.textContent).toBe('Plans7');
    expect(document.getElementById('board-plans-head')?.textContent).toBe('PLANS7 plans');
  });

  it('folds into the Empty row with no open plan, is hidden when the server sends no plans block, and says so when it could not read them', () => {
    const view = new BoardView(() => {});
    view.render(snapshot([plan('one', { name: 'Pantry Pal' })]));
    expect(band().hidden).toBe(false);
    expect(band().querySelector('.board-plans__more')).toBeNull();
    expect(pill()).toBeNull();
    view.render(snapshot([]));
    expect(band().hidden).toBe(true);
    expect(band().childElementCount).toBe(0);
    // No open plan: PLANS is a pill in the Empty row, first, as the
    // shortcut strip orders it; the pill is the way to All plans.
    expect(folded()).toEqual(['plans', 'in-flight', 'pipeline', 'for-gru', 'settled', 'cold']);
    const empty = pill()!;
    expect(empty.getAttribute('href')).toBe('/plan');
    expect(empty.dataset.empty).toBe('true');
    expect(empty.dataset.unknown).toBe('false');
    expect(empty.querySelector('.board-folded__label')?.textContent).toBe('PLANS');
    expect(empty.querySelector('.board-folded__count')?.textContent).toBe('0');
    expect(empty.querySelector('.board-folded__reason')?.textContent).toBe('no open plans · All plans');
    expect(empty.title).toBe('no open plans · All plans');
    expect(empty.getAttribute('aria-label')).toBe('PLANS 0, no open plans · All plans');
    // An open plan brings the band back and takes the pill away.
    view.render(snapshot([plan('one')]));
    expect(band().hidden).toBe(false);
    expect(pill()).toBeNull();
    // A server from before the band sends no block: no band, no pill.
    view.render(snapshot());
    expect(band().hidden).toBe(true);
    expect(pill()).toBeNull();
    // A server that could not read the plans: never a calm "no plans".
    view.render(snapshot(null));
    expect(band().hidden).toBe(false);
    expect(band().dataset.state).toBe('unreadable');
    expect(pill()).toBeNull();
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

  it('hands the focus to "All plans" when the plan it was on leaves the band', () => {
    const view = new BoardView(() => {});
    view.render(snapshot([plan('a', { name: 'Alpha' }), plan('b', { name: 'Beta' })]));
    rows()[1]?.querySelector<HTMLAnchorElement>('a.board-plan__name')?.focus();
    expect(document.activeElement?.textContent).toBe('Beta');
    view.render(snapshot([plan('a', { name: 'Alpha' })]));
    expect(document.activeElement?.classList.contains('board-plans__all')).toBe(true);
    // The same when the push says the plans could not be read.
    view.render(snapshot([plan('a', { name: 'Alpha' })]));
    rows()[0]?.querySelector<HTMLAnchorElement>('a.board-plan__name')?.focus();
    view.render(snapshot(null));
    expect(document.activeElement?.closest('.board-plans__unreadable')).not.toBeNull();
  });

  it('hands the focus to the PLANS pill when the band folds with the focus in it, back to All plans when it returns, and to IN FLIGHT when PLANS goes', () => {
    const view = new BoardView(() => {});
    const inFlight = (): boolean => document.activeElement === document.querySelector('#board-nav .board-nav__link[data-nav="in-flight"]');
    // A plan's name, then no open plan: the pill, the way to All plans.
    view.render(snapshot([plan('a')]));
    rows()[0]?.querySelector<HTMLAnchorElement>('a.board-plan__name')?.focus();
    view.render(snapshot([]));
    expect(band().hidden).toBe(true);
    expect(document.activeElement).toBe(pill());
    // The pill, then a plan opens: All plans on the band.
    view.render(snapshot([plan('a')]));
    expect(document.activeElement?.classList.contains('board-plans__all')).toBe(true);
    // All plans on the band, then none open: the pill again.
    view.render(snapshot([]));
    expect(document.activeElement).toBe(pill());
    // The pill, then a server with no plans block: IN FLIGHT.
    view.render(snapshot());
    expect(inFlight()).toBe(true);
    // All plans, then a server with no plans block.
    view.render(snapshot([plan('a')]));
    band().querySelector<HTMLAnchorElement>('.board-plans__all')?.focus();
    view.render(snapshot());
    expect(inFlight()).toBe(true);
    // The PLANS shortcut itself stays when PLANS folds, and goes with it.
    view.render(snapshot([plan('a')]));
    document.querySelector<HTMLAnchorElement>('#board-nav .board-nav__link[data-nav="plans"]')?.focus();
    expect(document.activeElement?.getAttribute('data-nav')).toBe('plans');
    view.render(snapshot([]));
    expect(document.activeElement?.getAttribute('data-nav')).toBe('plans');
    view.render(snapshot());
    expect(inFlight()).toBe(true);
    // Focus elsewhere stays where it is.
    view.render(snapshot([plan('a')]));
    document.querySelector<HTMLAnchorElement>('#board-nav .board-nav__link[data-nav="settled"]')?.focus();
    view.render(snapshot([]));
    expect(document.activeElement?.getAttribute('data-nav')).toBe('settled');
  });

  it('keeps the focus on "All plans" across a push, and when the push says the plans could not be read', () => {
    const view = new BoardView(() => {});
    view.render(snapshot([plan('a')]));
    band().querySelector<HTMLAnchorElement>('.board-plans__all')?.focus();
    view.render(snapshot([plan('a'), plan('b')]));
    expect(document.activeElement?.classList.contains('board-plans__all')).toBe(true);
    expect(band().contains(document.activeElement)).toBe(true);
    view.render(snapshot(null));
    expect(document.activeElement?.classList.contains('board-plans__all')).toBe(true);
    expect(document.activeElement?.closest('.board-plans__unreadable')).not.toBeNull();
  });
});

describe('FOR YOU plan rows', () => {
  beforeEach(mountBoardDom);

  it('says in GC\'s one line why it could not create a plan\'s repository, and opens the plan', () => {
    const view = new BoardView(() => {});
    const failed = plan('plan-pantry', {
      name: 'Pantry Pal', shape: 'agreed',
      repoFailure: { name: 'pantry-pal', words: 'gh is signed out of github.com: run `gh auth login --hostname github.com`, then try again.', failedAt: minutesAgo(3) },
    });
    view.render(snapshot([failed]));
    const row = document.querySelector<HTMLElement>('#board-owner .board-owner__row--plan')!;
    expect(row.classList.contains('board-owner__row--plan-repository')).toBe(true);
    expect(row.dataset.reason).toBe('repository');
    expect(row.querySelector('.board-owner__plan-headline')?.textContent).toBe('GC couldn\'t create pantry-pal for Pantry Pal');
    expect(row.querySelector('.board-owner__plan-when')?.textContent).toBe('failed 3m');
    expect(row.querySelector('.board-owner__plan-consequence')?.textContent).toBe('gh is signed out of github.com: run the line on the Plan page, then try again. Nothing was handed over.');
    const open = row.querySelector<HTMLAnchorElement>('a.board-owner__plan-open');
    expect([open?.textContent, open?.getAttribute('href'), open?.dataset.actionId]).toEqual(['Open the build plan', '/plan/plan-pantry?build=1', 'owner-plan-repository:plan-pantry']);
  });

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
    const kind = row.querySelector('.board-owner__plan-strip .board-owner__plan-kind');
    expect(kind?.textContent).toBe('🗺️ Plan');
    const open = row.querySelector<HTMLAnchorElement>('a.board-owner__plan-open');
    expect(open?.textContent).toBe('Open the deck');
    expect(open?.title).toBe('Opens Pantry Pal in the Plan room with 4 questions ready, one at a time');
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

  it('says on FOR YOU that an agreed plan\'s build plan is ready, in yellow, as good news, only while approvable says there is something to approve', () => {
    const view = new BoardView(() => {});
    const summary = { total: 5, merged: 0, ready: 0, failed: 0, held: 0, started: false, unreadable: false, approvable: true };
    const pantry = plan('plan-pantry', { name: 'Pantry Pal', shape: 'agreed', blueprintRevision: 3, updatedAt: minutesAgo(4), build: summary });
    view.render(snapshot([pantry]));
    const owner = document.getElementById('board-owner')!;
    const row = owner.querySelector<HTMLElement>('.board-owner__row--plan')!;
    expect([row.dataset.reason, row.classList.contains('board-owner__row--plan-build')]).toEqual(['build', true]);
    expect(row.querySelector('.board-owner__plan-headline')?.textContent).toBe('The build plan for Pantry Pal is ready');
    expect(row.querySelector('.board-owner__plan-when')?.textContent).toBe('ready 4m');
    expect(row.querySelector('.board-owner__plan-consequence')?.textContent).toBe('Nothing is built until you approve it. Read it, untick what should wait, then approve.');
    const open = row.querySelector<HTMLAnchorElement>('a.board-owner__plan-open')!;
    expect([open.textContent, open.getAttribute('href'), open.title, open.dataset.actionId]).toEqual([
      'Open the build plan', '/plan/plan-pantry?build=1', 'Opens Pantry Pal in the Plan room at its build plan', 'owner-plan-build:plan-pantry',
    ]);
    expect([owner.querySelector('.board-band__count-num')?.textContent, owner.dataset.attention]).toEqual(['1', 'ready']);
    expect(document.querySelectorAll('#notification-list .board-owner__row--plan-build')).toHaveLength(1);
    // A card waiting asks first; the build plan's row comes back after.
    view.render(snapshot([{ ...pantry, openQuestions: 1, oldestWaitingAt: minutesAgo(1) }]));
    expect([...owner.querySelectorAll<HTMLElement>('.board-owner__row--plan')].map((node) => node.dataset.reason)).toEqual(['questions']);
    // Handed over with nothing left to approve: no row on FOR YOU.
    view.render(snapshot([{ ...pantry, build: { ...summary, started: true, approvable: false } }]));
    expect(owner.querySelectorAll('.board-owner__row--plan')).toHaveLength(0);
    // Something new or changed to approve on a build that started: the row is back.
    view.render(snapshot([{ ...pantry, build: { ...summary, started: true } }]));
    expect(owner.querySelectorAll('.board-owner__row--plan-build')).toHaveLength(1);
    // The server does not say (an older one): never yes.
    view.render(snapshot([{ ...pantry, build: { total: 5, merged: 0, ready: 0, failed: 0, held: 0, started: false, unreadable: false } }]));
    expect(owner.querySelectorAll('.board-owner__row--plan-build')).toHaveLength(0);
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

  it('keeps the focus on Open the deck across a push, on FOR YOU and in the bell', () => {
    const view = new BoardView(() => {});
    const pantry = plan('plan-pantry', { name: 'Pantry Pal', openQuestions: 2, oldestWaitingAt: minutesAgo(5) });
    view.render(snapshot([pantry]));
    document.querySelector<HTMLAnchorElement>('#board-owner a.board-owner__plan-open')?.focus();
    view.render(snapshot([{ ...pantry, openQuestions: 3 }]));
    expect(document.activeElement?.closest('#board-owner')).not.toBeNull();
    expect((document.activeElement as HTMLAnchorElement | null)?.getAttribute('href')).toBe('/plan/plan-pantry?deck=1');
    const bellOpen = document.querySelector<HTMLAnchorElement>('#notification-list a.board-owner__plan-open');
    expect(bellOpen?.dataset.focusKey).toBe('bell:owner-plan:plan-pantry');
    bellOpen?.focus();
    view.render(snapshot([{ ...pantry, openQuestions: 4 }]));
    expect(document.activeElement?.closest('#notification-list')).not.toBeNull();
    expect((document.activeElement as HTMLAnchorElement | null)?.dataset.focusKey).toBe('bell:owner-plan:plan-pantry');
  });
});

/** A plan's page read, as the Plan room gets it, for the same facts. */
function roomView(facts: { readonly revision: number; readonly shape: 'drafting' | 'agreed' | null; readonly waiting: number }): PlanViewJson {
  const at = '2026-12-16T10:00:00.000Z';
  const blueprint: PlanBlueprintJson | null = facts.revision === 0
    ? null
    : facts.shape === null
      ? ({ planId: 'plan-same', revision: facts.revision, createdAt: at, format: 1, body: '# Notes' } as PlanBlueprintJson)
      : ({ planId: 'plan-same', revision: facts.revision, createdAt: at, format: 2, document: { shape: facts.shape } } as unknown as PlanBlueprintJson);
  const questions = Array.from({ length: facts.waiting }, (_, index) => ({ key: `q${index}`, status: 'open' }) as PlanViewQuestionJson);
  return {
    plan: {
      id: 'plan-same', name: 'Same plan', repo: null, status: 'planning', blueprintRevision: facts.revision, createdAt: at, updatedAt: at,
      openQuestions: facts.waiting, oldestWaitingAt: facts.waiting > 0 ? at : null, shape: facts.shape,
    },
    blueprint,
    questions,
    marks: [],
    notes: [],
    unreadableNotes: 0, helpers: [], unreadableHelpers: 0, research: [], unreadableResearch: 0, researchSearch: true,
  } as PlanViewJson;
}

describe('the band and the strip', () => {
  beforeEach(mountBoardDom);

  it('read alike at every stage: the same steps, states, colours and words', () => {
    const cases = [
      { revision: 0, shape: null, waiting: 0 },
      { revision: 0, shape: null, waiting: 1 },
      { revision: 1, shape: 'drafting', waiting: 0 },
      { revision: 2, shape: 'drafting', waiting: 3 },
      { revision: 1, shape: null, waiting: 2 },
      { revision: 3, shape: 'agreed', waiting: 0 },
    ] as const;
    const view = new BoardView(() => {});
    const strip = mountPlanStageStrip();
    for (const facts of cases) {
      view.render(snapshot([plan('plan-same', {
        blueprintRevision: facts.revision,
        shape: facts.shape,
        openQuestions: facts.waiting,
        oldestWaitingAt: facts.waiting > 0 ? minutesAgo(1) : null,
      })]));
      const onBand = [...rows()[0]!.querySelectorAll<HTMLElement>('.board-plan__stage')].map((chip) => [
        chip.dataset.step, chip.dataset.state, chip.dataset.tone, chip.getAttribute('aria-current'),
        chip.firstChild?.textContent, chip.querySelector('.board-plan__sr')?.textContent?.replace(/^, /u, ''),
      ]);
      strip.update(roomView(facts));
      const inRoom = [...strip.root.querySelectorAll<HTMLElement>('.plan-stage__step')].map((step) => [
        step.dataset['step'], step.dataset['state'], step.querySelector<HTMLElement>('.plan-stage__chip')?.dataset['tone'], step.getAttribute('aria-current'),
        step.querySelector('.plan-stage__name')?.textContent, step.querySelector('.plan-stage__chip')?.textContent,
      ]);
      expect(onBand, JSON.stringify(facts)).toEqual(inRoom);
    }
  });
});
