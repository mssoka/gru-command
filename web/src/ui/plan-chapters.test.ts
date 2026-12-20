// @vitest-environment happy-dom

/**
 * The Blueprint as six chapters (owner ruling 2026-12-19, look C
 * "Chapters"): a road of six stops in story order, one chapter on screen,
 * Back and a named Next, Finish and the end card, the dots, the keys a
 * screen reader user moves with, and a link that opens a chapter and lights
 * its spot. The page wiring is in plan-room.test.ts.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { el } from './dom.js';
import { CHAPTERS, FLASH_MS, PlanChapters, chapterOfPart, openingChapter, type ChapterDot, type ChapterKey } from './plan-chapters.js';

afterEach(() => {
  vi.useRealTimers();
  document.body.replaceChildren();
});

/** The Blueprint host's root as mountPlanBlueprint draws it: its mounts,
 * then the sections with one block for each key given. */
function hostBody(blocks: readonly string[], { flow = true, build = true } = {}): HTMLElement {
  const body = el('div', 'plan-doc__body');
  const buildMount = el('div', 'plan-doc__build');
  buildMount.hidden = !build;
  const waves = el('h3', 'plan-waves__title', 'Build plan');
  buildMount.append(waves);
  const flowMount = el('div', 'plan-doc__flow');
  flowMount.hidden = !flow;
  flowMount.append(el('h3', 'plan-flow__heading', 'How it works'));
  const left = el('div', 'plan-doc__left');
  left.hidden = true;
  const sections = el('div', 'plan-doc__sections');
  for (const key of blocks) {
    const block = el('section', 'plan-bp__block');
    block.dataset['block'] = key;
    block.append(el('h3', 'plan-bp__title', key), el('p', 'plan-bp__spot', `${key} words`));
    sections.append(block);
  }
  body.append(buildMount, flowMount, left, sections);
  return body;
}

const EVERY_BLOCK = ['what', 'who', 'done', 'scope', 'today', 'how', 'requirements', 'decisions', 'assumed', 'parked'];

function mount(body = hostBody(EVERY_BLOCK), endRows: (into: HTMLElement) => void = (into) => into.append(el('p', 'row', 'Nothing waits on you.'))): { chapters: PlanChapters; body: HTMLElement; changes: string[] } {
  const changes: string[] = [];
  const chapters = new PlanChapters({ body, endRows, version: () => 3, onChange: (key, ending) => changes.push(ending ? 'end' : key) });
  const page = el('div', 'plan-doc');
  page.append(chapters.road, chapters.card);
  document.body.append(page);
  chapters.sync();
  return { chapters, body, changes };
}

const $ = <T extends HTMLElement = HTMLElement>(selector: string): T => {
  const node = document.querySelector<T>(selector);
  if (node === null) throw new Error(`${selector} is not on the page`);
  return node;
};
const tab = (key: ChapterKey) => $<HTMLButtonElement>(`#plan-tab-${key}`);
const selected = (): string[] => [...document.querySelectorAll<HTMLElement>('[role="tab"][aria-selected="true"]')].map((node) => node.dataset['chapter']!);
const key = (target: HTMLElement, name: string) => target.dispatchEvent(new KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true }));

describe('the Blueprint\'s road (owner ruling 2026-12-19)', () => {
  it('is a tablist named "Blueprint sections" of six stops in story order, each saying its place', () => {
    mount();
    const list = $('#plan-tabs');
    expect(list.getAttribute('role')).toBe('tablist');
    expect(list.getAttribute('aria-label')).toBe('Blueprint sections');
    const tabs = [...list.querySelectorAll<HTMLElement>('[role="tab"]')];
    expect(tabs.map((node) => node.querySelector('.plan-road__name')?.textContent)).toEqual(['The idea', 'How it works', 'Requirements', 'How it\'s built', 'Decisions', 'Build plan']);
    expect(tabs.map((node) => `${node.getAttribute('aria-posinset')} of ${node.getAttribute('aria-setsize')}`)).toEqual(['1 of 6', '2 of 6', '3 of 6', '4 of 6', '5 of 6', '6 of 6']);
    for (const node of tabs) expect(node.getAttribute('aria-controls')).toBe('plan-chapter-panel');
    // The chapter is a tabpanel named by its stop.
    expect($('#plan-chapter-panel').getAttribute('role')).toBe('tabpanel');
    expect($('#plan-chapter-panel').getAttribute('aria-labelledby')).toBe('plan-tab-idea');
  });

  it('lets Tab reach only the chosen stop, and lights the road walked so far', () => {
    const { chapters } = mount();
    chapters.show('requirements', { focus: 'none' });
    expect(CHAPTERS.map((chapter) => tab(chapter.key).tabIndex)).toEqual([-1, -1, 0, -1, -1, -1]);
    expect(selected()).toEqual(['requirements']);
    expect(CHAPTERS.map((chapter) => tab(chapter.key).classList.contains('is-walked'))).toEqual([true, true, false, false, false, false]);
    expect($('.plan-road__walk').style.getPropertyValue('--walked')).toBe('0.4');
    expect($('.plan-road__where').textContent).toBe('3 of 6 · Requirements');
  });

  it('moves with ← and → (round the ends) and Home and End, showing each stop and keeping the focus on it', () => {
    const { chapters } = mount();
    tab('idea').focus();
    key(tab('idea'), 'ArrowRight');
    expect(chapters.current).toBe('flow');
    expect(document.activeElement).toBe(tab('flow'));
    key(tab('flow'), 'End');
    expect(chapters.current).toBe('build');
    expect(document.activeElement).toBe(tab('build'));
    key(tab('build'), 'ArrowRight');
    expect(chapters.current).toBe('idea');
    key(tab('idea'), 'ArrowLeft');
    expect(chapters.current).toBe('build');
    key(tab('build'), 'Home');
    expect(chapters.current).toBe('idea');
    expect(document.activeElement).toBe(tab('idea'));
  });

  it('shows one chapter\'s blocks at a time, with "What is there today" in How it\'s built', () => {
    const { chapters, body } = mount();
    const grouping: Record<string, string> = {};
    for (const chapter of CHAPTERS) {
      chapters.show(chapter.key, { focus: 'none' });
      expect(body.dataset['chapter']).toBe(chapter.key);
      grouping[chapter.key] = chapter.blocks.join(' ');
    }
    expect(grouping).toEqual({
      idea: 'what who done scope',
      flow: '',
      requirements: 'requirements',
      built: 'today how',
      decisions: 'decisions assumed parked',
      build: 'build',
    });
  });

  it('says how many of a chapter\'s blocks are drawn, so a lone one takes the whole width', () => {
    const { chapters, body } = mount(hostBody(['what', 'who', 'how']));
    expect(body.dataset['blocks']).toBe('2');
    chapters.show('built', { focus: 'none' });
    expect(body.dataset['blocks']).toBe('1');
  });

  it('marks a stop that waits with a dot, says "waits on you" for it, and drops it when nothing waits', () => {
    const { chapters } = mount();
    chapters.setDots(new Map<ChapterKey, ChapterDot>([['requirements', 'wait'], ['build', 'ready']]));
    expect(tab('requirements').querySelector<HTMLElement>('.plan-road__dot')!.hidden).toBe(false);
    expect(tab('requirements').querySelector<HTMLElement>('.plan-road__dot')!.dataset['tone']).toBe('wait');
    expect(tab('requirements').querySelector('.plan-road__sr')!.textContent).toBe(', waits on you');
    expect(tab('build').querySelector<HTMLElement>('.plan-road__dot')!.dataset['tone']).toBe('ready');
    expect(tab('idea').querySelector<HTMLElement>('.plan-road__dot')!.hidden).toBe(true);
    expect(tab('idea').querySelector('.plan-road__sr')!.textContent).toBe('');
    chapters.setDots(new Map());
    expect(tab('requirements').querySelector<HTMLElement>('.plan-road__dot')!.hidden).toBe(true);
    expect(tab('requirements').querySelector('.plan-road__sr')!.textContent).toBe('');
  });
});

describe('Back, Next and Finish (owner ruling 2026-12-19)', () => {
  it('names the chapter each goes to, says where the reader is, and puts the focus on the chapter\'s heading', () => {
    const { chapters, changes } = mount();
    // The first chapter has no Back.
    expect($('#plan-chapter-back').hidden).toBe(true);
    expect($('#plan-chapter-pos').textContent).toBe('1 of 6');
    expect($('#plan-chapter-next').textContent).toBe('Next: How it works ›');
    $('#plan-chapter-next').click();
    expect(chapters.current).toBe('flow');
    // How it works' own heading is the chapter's: Expand is on its line.
    expect(document.activeElement).toBe($('.plan-flow__heading'));
    expect($('.plan-chapter__head').hidden).toBe(true);
    $('#plan-chapter-next').click();
    expect(chapters.current).toBe('requirements');
    expect(document.activeElement).toBe($('#plan-chapter-title'));
    expect($('#plan-chapter-title').textContent).toBe('3Requirements');
    expect($('#plan-chapter-back').hidden).toBe(false);
    expect($('#plan-chapter-back').textContent).toBe('‹ Back: How it works');
    expect($('#plan-chapter-pos').textContent).toBe('3 of 6');
    expect($('#plan-chapter-next').textContent).toBe('Next: How it\'s built ›');
    $('#plan-chapter-back').click();
    expect(chapters.current).toBe('flow');
    expect(changes).toEqual(['flow', 'requirements', 'flow']);
  });

  it('slides the card the way it moves, and only when it moves', () => {
    const { chapters } = mount();
    const card = $('#plan-chapter');
    $('#plan-chapter-next').click();
    expect(card.classList.contains('plan-chapter--next')).toBe(true);
    $('#plan-chapter-back').click();
    expect(card.classList.contains('plan-chapter--back')).toBe(true);
    expect(card.classList.contains('plan-chapter--next')).toBe(false);
    // The slide ends with its animation.
    $('#plan-chapter-panel').dispatchEvent(new Event('animationend', { bubbles: true }));
    expect(card.className).toBe('plan-chapter');
    // A tab moved to by the keys slides too; showing the chapter on screen does not.
    chapters.show('idea', { focus: 'none' });
    expect(card.className).toBe('plan-chapter');
  });

  it('reads Finish at the last stop and shows the end card, which takes the focus and goes back or starts again', () => {
    const { chapters, changes } = mount();
    chapters.show('build', { focus: 'none' });
    expect($('#plan-chapter-next').textContent).toBe('Finish ›');
    $('#plan-chapter-next').click();
    expect(chapters.atEnd).toBe(true);
    expect($('#plan-chapter-panel').hidden).toBe(true);
    expect($('#plan-chapter-end').hidden).toBe(false);
    expect(document.activeElement).toBe($('#plan-chapter-end'));
    expect($('#plan-chapter-end').getAttribute('aria-label')).toBe('End of the Blueprint');
    expect($('.plan-chapter__end-label').textContent).toBe('End of the Blueprint · version 3');
    expect($('.plan-chapter__end-title').textContent).toBe('That\'s all six chapters.');
    expect($('.plan-chapter__end-rows').textContent).toBe('Nothing waits on you.');
    // The footer goes while the end card is up.
    expect($('.plan-chapter__foot').hidden).toBe(true);
    // No stop is chosen over the hidden panel: the whole road is walked,
    // and Tab still reaches the road at Build plan.
    const stops = [...document.querySelectorAll<HTMLElement>('.plan-road__stop')];
    expect(stops.map((stop) => [stop.getAttribute('aria-selected'), stop.classList.contains('is-walked'), stop.tabIndex])).toEqual([
      ['false', true, -1], ['false', true, -1], ['false', true, -1], ['false', true, -1], ['false', true, -1], ['false', true, 0],
    ]);
    expect($('#plan-chapter-end-back').textContent).toBe('‹ Back: Build plan');
    $('#plan-chapter-end-back').click();
    expect(chapters.atEnd).toBe(false);
    expect(chapters.current).toBe('build');
    expect(document.activeElement).toBe($('.plan-waves__title'));
    expect([$('#plan-tab-build').getAttribute('aria-selected'), $('#plan-tab-build').classList.contains('is-walked')]).toEqual(['true', false]);
    $('#plan-chapter-next').click();
    expect($('#plan-chapter-again').textContent).toBe('↺ Start again from The idea');
    $('#plan-chapter-again').click();
    expect(chapters.current).toBe('idea');
    expect(document.activeElement).toBe($('#plan-chapter-title'));
    expect(changes).toEqual(['build', 'end', 'build', 'end', 'idea']);
  });

  it('fills the end card again when what it says changes while it is up', () => {
    let waiting = 2;
    const { chapters } = mount(undefined, (into) => into.append(el('p', '', `${waiting} things wait on you.`)));
    chapters.show('build', { focus: 'none' });
    chapters.next();
    expect($('.plan-chapter__end-rows').textContent).toBe('2 things wait on you.');
    waiting = 1;
    chapters.refreshEnd();
    expect($('.plan-chapter__end-rows').textContent).toBe('1 things wait on you.');
  });
});

describe('a chapter with nothing in it, and a Blueprint with no chapters', () => {
  it('says what the version lacks in place of an empty card', async () => {
    const { chapters } = mount(hostBody(['what'], { flow: false, build: false }));
    chapters.show('requirements', { focus: 'none' });
    expect($('#plan-chapter-empty').hidden).toBe(false);
    expect($('#plan-chapter-empty').textContent).toBe('This version has no requirements yet.');
    chapters.show('build', { focus: 'heading' });
    expect($('#plan-chapter-empty').textContent).toBe('This version has no build plan yet.');
    // With no build plan drawn, the card's own heading is the chapter's.
    expect(document.activeElement).toBe($('#plan-chapter-title'));
    chapters.show('idea', { focus: 'none' });
    expect($('#plan-chapter-empty').hidden).toBe(true);
  });

  it('turns the road and the footer off for a phase-1 Blueprint, one text', async () => {
    const body = hostBody([]);
    const { chapters } = mount(body);
    expect($('#plan-road').hidden).toBe(false);
    body.querySelector('.plan-doc__sections')!.replaceChildren(el('div', 'plan-doc__md', 'One text'));
    chapters.sync();
    expect($('#plan-road').hidden).toBe(true);
    expect($('.plan-chapter__foot').hidden).toBe(true);
    expect(body.dataset['chapter']).toBeUndefined();
    expect($('#plan-chapter-panel').hasAttribute('role')).toBe(false);
    expect($('.plan-chapter__head').hidden).toBe(true);
  });

  it('reads the mounts again by itself when the Blueprint redraws them', async () => {
    const body = hostBody([]);
    mount(body);
    body.querySelector('.plan-doc__sections')!.replaceChildren(el('div', 'plan-doc__md', 'One text'));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect($('#plan-road').hidden).toBe(true);
  });

  it('stops watching and puts out a lit spot while no plan is drawn, and watches again once one is', async () => {
    const body = hostBody(EVERY_BLOCK);
    const { chapters } = mount(body);
    const sections = body.querySelector<HTMLElement>('.plan-doc__sections')!;
    const blocks = [...sections.children];
    const spot = body.querySelector<HTMLElement>('[data-block="assumed"] .plan-bp__spot')!;
    vi.useFakeTimers();
    chapters.reveal(spot);
    chapters.reveal(spot);
    expect(vi.getTimerCount()).toBe(1);
    chapters.rest();
    expect([vi.getTimerCount(), spot.classList.contains('plan-chapter__flash')]).toEqual([0, false]);
    vi.useRealTimers();
    // At rest a redraw is not read: the next plan's parts are read when drawn.
    sections.replaceChildren(el('div', 'plan-doc__md', 'One text'));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect($('#plan-road').hidden).toBe(false);
    chapters.follow();
    expect($('#plan-road').hidden).toBe(true);
    // Followed, it reads a redraw by itself again.
    sections.replaceChildren(...blocks);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect($('#plan-road').hidden).toBe(false);
    // Gone, it lets go too.
    chapters.reveal(spot);
    chapters.dispose();
    expect(spot.classList.contains('plan-chapter__flash')).toBe(false);
  });
});

describe('a link into a chapter (owner ruling 2026-12-19)', () => {
  it('opens the chapter its spot is in, without moving the focus, and lights the spot for a moment', () => {
    vi.useFakeTimers();
    const { chapters, body } = mount();
    const spot = body.querySelector<HTMLElement>('[data-block="assumed"] .plan-bp__spot')!;
    chapters.reveal(spot);
    expect(chapters.current).toBe('decisions');
    expect(document.activeElement).toBe(document.body);
    expect(spot.classList.contains('plan-chapter__flash')).toBe(true);
    vi.advanceTimersByTime(FLASH_MS);
    expect(spot.classList.contains('plan-chapter__flash')).toBe(false);
  });

  it('opens How it works or the build plan for a spot in their mounts, and leaves a spot on every chapter where it is', () => {
    const { chapters, body } = mount();
    chapters.reveal(body.querySelector<HTMLElement>('.plan-flow__heading')!);
    expect(chapters.current).toBe('flow');
    chapters.reveal(body.querySelector<HTMLElement>('.plan-waves__title')!);
    expect(chapters.current).toBe('build');
    const tray = el('section', 'plan-notes');
    body.querySelector('.plan-doc__sections')!.append(tray);
    chapters.reveal(tray);
    expect(chapters.current).toBe('build');
    // A whole mount is its chapter, not a spot to light.
    const flow = body.querySelector<HTMLElement>('.plan-doc__flow')!;
    chapters.reveal(flow);
    expect(chapters.current).toBe('flow');
    expect(flow.classList.contains('plan-chapter__flash')).toBe(false);
  });

  it('closes the end card for a link', () => {
    const { chapters, body } = mount();
    chapters.show('build', { focus: 'none' });
    chapters.next();
    chapters.reveal(body.querySelector<HTMLElement>('[data-block="what"] .plan-bp__spot')!);
    expect(chapters.atEnd).toBe(false);
    expect(chapters.current).toBe('idea');
  });

  it('maps a conflict\'s part to its chapter', () => {
    expect(chapterOfPart('requirement-R2')).toBe('requirements');
    expect(chapterOfPart('step-3')).toBe('flow');
    expect(chapterOfPart('assumption-a1')).toBe('decisions');
    expect(chapterOfPart('heist-shared-list')).toBe('build');
    expect(chapterOfPart('something-else')).toBeNull();
  });
});

describe('the chapter a plan opens on (owner ruling 2026-12-19, option A of plan-for-you)', () => {
  it('is Build plan once approved, else The idea: a dot no longer picks it (what waits is on FOR YOU)', () => {
    expect(openingChapter(true)).toBe('build');
    expect(openingChapter(false)).toBe('idea');
  });
});

describe('folded under the standing band (owner 2026-12-20)', () => {
  /** The chapters with `onUnfold` counted, as the Plan room mounts them. */
  function folding(): { chapters: PlanChapters; body: HTMLElement; changes: string[]; unfolds: () => number } {
    const body = hostBody(EVERY_BLOCK);
    const changes: string[] = [];
    let unfolds = 0;
    const chapters = new PlanChapters({
      body, endRows: (into) => into.append(el('p', 'row', 'Nothing waits on you.')), version: () => 3,
      onChange: (key, ending) => changes.push(ending ? 'end' : key), onUnfold: () => { unfolds += 1; },
    });
    const page = el('div', 'plan-doc');
    page.append(chapters.road, chapters.card);
    document.body.append(page);
    chapters.sync();
    return { chapters, body, changes, unfolds: () => unfolds };
  }

  it('hides the road, the chapter heading and the footer, and shows the build plan alone', () => {
    const { chapters, changes } = folding();
    chapters.show('decisions', { focus: 'none' });
    chapters.fold(true);
    expect([chapters.folded, chapters.current]).toEqual([true, 'build']);
    expect([chapters.road.hidden, $('.plan-chapter__head').hidden, $('.plan-chapter__foot').hidden, $('#plan-chapter').dataset['folded']]).toEqual([true, true, true, 'true']);
    expect($('#plan-chapter-panel').hidden).toBe(false);
    expect(changes.at(-1)).toBe('build');
    // Folding again changes nothing.
    chapters.fold(true);
    expect(changes.filter((change) => change === 'build')).toHaveLength(1);
    chapters.fold(false);
    expect([chapters.folded, chapters.road.hidden, $('.plan-chapter__foot').hidden, $('#plan-chapter').dataset['folded']]).toEqual([false, false, false, 'false']);
    expect(chapters.current).toBe('build');
  });

  it('unfolds first for a stop shown or a link revealed, and says so', () => {
    const { chapters, body, unfolds } = folding();
    chapters.fold(true);
    chapters.show('idea', { focus: 'none' });
    expect([chapters.folded, chapters.current, chapters.road.hidden, unfolds()]).toEqual([false, 'idea', false, 1]);
    chapters.fold(true);
    chapters.reveal(body.querySelector<HTMLElement>('[data-block="assumed"] .plan-bp__spot')!);
    expect([chapters.folded, chapters.current, unfolds()]).toEqual([false, 'decisions', 2]);
    // Not folded: nothing to say.
    chapters.unfold();
    expect(unfolds()).toBe(2);
  });

  it('has no Finish and no end card at the last stop once the plan is approved; Back stays', () => {
    const { chapters, changes } = folding();
    chapters.setEndless(true);
    chapters.show('build', { focus: 'none' });
    expect([$('#plan-chapter-next').hidden, $('#plan-chapter-back').hidden, $('#plan-chapter-pos').textContent]).toEqual([true, false, '6 of 6']);
    chapters.next();
    expect([chapters.atEnd, $('#plan-chapter-end').hidden]).toEqual([false, true]);
    expect(changes).not.toContain('end');
    chapters.show('decisions', { focus: 'none' });
    expect([$('#plan-chapter-next').hidden, $('#plan-chapter-next').textContent]).toEqual([false, 'Next: Build plan ›']);
    chapters.setEndless(false);
    chapters.show('build', { focus: 'none' });
    expect([$('#plan-chapter-next').hidden, $('#plan-chapter-next').textContent]).toEqual([false, 'Finish ›']);
  });

  it('puts an end card that is up away when the plan is approved, the focus on the build plan\'s heading if the card had it', () => {
    const { chapters } = folding();
    chapters.show('build', { focus: 'none' });
    chapters.next();
    expect(document.activeElement).toBe($('#plan-chapter-end'));
    chapters.setEndless(true);
    expect([chapters.atEnd, $('#plan-chapter-end').hidden, $('#plan-chapter-panel').hidden, chapters.current]).toEqual([false, true, false, 'build']);
    expect(document.activeElement).toBe($('.plan-waves__title'));
  });
});
