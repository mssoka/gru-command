// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PlanClient, PlanClientError, type PlanNoteJson, type PlanPictureJson, type PlanPictureTheme } from '../lib/plan-client.js';
import type { PictureShelfOptions } from './plan-pictures.js';
import { pictureDescription, PlanPictureShelf, PICTURE_PLAY_MS } from './plan-pictures.js';

/**
 * Margo's pictures drawn (#693 phase 5): a figure's words for a screen
 * reader, the flip-through, a figure kept through a redraw of the page, a
 * drawing fetched again in the other theme, a clip that never starts by
 * itself, a picture gone, and what the client takes as a picture.
 */

const PLAN = 'plan-0123456789ab';

const picture = (key: string, more: Partial<PlanPictureJson> = {}): PlanPictureJson => ({
  key, version: 1, kind: 'drawing', mediaType: 'image/svg+xml', title: `Screen ${key}`, description: `What ${key} is for.`,
  reads: [`${key} heading`, 'Add an item'], width: 390, height: 844, bytes: 100, addedAt: 't', ...more,
});

const shelves: PlanPictureShelf[] = [];
afterEach(() => {
  for (const shelf of shelves.splice(0)) shelf.dispose();
  document.body.replaceChildren();
  document.documentElement.classList.remove('dark');
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

let urls = 0;
/** What GC sends for each picture: its own type, unless a test says. */
function shelfOf(
  pictures: readonly PlanPictureJson[],
  sent: (picture: PlanPictureJson) => string = (picture) => picture.mediaType,
  load?: (picture: PlanPictureJson, key: string, version: number, theme: PlanPictureTheme) => Promise<Blob>,
  extra: Partial<PictureShelfOptions> = {},
) {
  const made: Blob[] = [];
  const revoked: string[] = [];
  vi.spyOn(URL, 'createObjectURL').mockImplementation((blob) => {
    made.push(blob as Blob);
    return `blob:test/${(urls += 1)}`;
  });
  vi.spyOn(URL, 'revokeObjectURL').mockImplementation((url) => { revoked.push(url); });
  const loads: string[] = [];
  const shelf = new PlanPictureShelf({
    pictures: (planId) => (planId === PLAN ? pictures : []),
    load: async (planId, key, version, theme: PlanPictureTheme) => {
      loads.push(`${planId} ${key}@${version} ${theme}`);
      if (key === 'broken') throw new PlanClientError('picture_gone', 'picture "broken" version 1 changed after it was stored', 410);
      const picture = pictures.find((one) => one.key === key && one.version === version)!;
      if (load !== undefined) return load(picture, key, version, theme);
      return new Blob([picture.kind === 'drawing' ? `<svg id="${key}"/>` : 'bytes'], { type: sent(picture) });
    },
    ...extra,
  });
  shelves.push(shelf);
  return { shelf, loads, made, revoked };
}

const settle = async (): Promise<void> => {
  for (let at = 0; at < 5; at += 1) await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 0));
};

describe('a figure', () => {
  it('names a picture by its title and describes it with her words, then the drawing\'s own', async () => {
    const { shelf, revoked } = shelfOf([picture('home')]);
    const figure = shelf.figure({ planId: PLAN, place: 'reply:7', refs: ['home@1'] });
    document.body.append(figure);
    await settle();
    const image = figure.querySelector('img')!;
    expect(image.alt).toBe('Screen home');
    // A drawing's own blob URL is revoked as soon as the image loads: the
    // image stays painted, and an opened address is already dead.
    const src = image.getAttribute('src')!;
    expect(src).toMatch(/^blob:test\//u);
    expect(revoked).toEqual([]);
    image.dispatchEvent(new Event('load'));
    expect(revoked).toEqual([src]);
    expect(document.getElementById(image.getAttribute('aria-describedby')!)!.textContent).toBe('What home is for. The screen says: home heading. Add an item.');
    // The visible title is the image's name already: read once.
    expect(figure.querySelector('.plan-fig__title')!.getAttribute('aria-hidden')).toBe('true');
    expect(pictureDescription({ description: 'A photo of the shelf.', reads: [] })).toBe('A photo of the shelf.');
    // Never wider beside the plan than it is drawn, nor than the screen's height lets it be.
    expect(figure.querySelector<HTMLElement>('.plan-fig__stage')!.style.maxWidth).toContain('390px');
    expect(figure.querySelector('.plan-fig__bar')!.textContent).toBe('See larger');
  });

  it('flips through two to six, from its buttons or the arrow keys, and plays only when asked', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const { shelf } = shelfOf([picture('a'), picture('b'), picture('c')]);
    const figure = shelf.figure({ planId: PLAN, place: 'section:what', refs: ['a@1', 'b@1', 'c@1'], label: 'What this is' });
    document.body.append(figure);
    await settle();
    const count = (): string => figure.querySelector('.plan-fig__count')!.textContent ?? '';
    const named = (text: string): HTMLButtonElement => [...figure.querySelectorAll('button')].find((button) => button.textContent === text)!;
    expect(figure.querySelector('[role="group"]')!.getAttribute('aria-label')).toBe('What this is: 3 pictures');
    expect([count(), named('‹ Back').disabled, named('Next ›').disabled]).toEqual(['1 of 3', true, false]);
    // Nothing moves by itself.
    vi.advanceTimersByTime(PICTURE_PLAY_MS * 3);
    expect(count()).toBe('1 of 3');
    named('Next ›').click();
    await settle();
    expect(count()).toBe('2 of 3');
    expect(figure.querySelector('img')!.alt).toBe('Screen b');
    expect(figure.querySelector('.plan-fig__status')!.textContent).toBe('Picture 2 of 3: Screen b');
    figure.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true }));
    expect(count()).toBe('1 of 3');
    named('Play').click();
    expect(named('Pause').getAttribute('aria-pressed')).toBe('true');
    vi.advanceTimersByTime(PICTURE_PLAY_MS);
    expect(count()).toBe('2 of 3');
    vi.advanceTimersByTime(PICTURE_PLAY_MS * 3);
    // It stops at the last.
    expect(count()).toBe('3 of 3');
    expect(named('Play').getAttribute('aria-pressed')).toBe('false');
  });

  it('is the same element when the page draws again, where the owner left it, with nothing fetched twice', async () => {
    const { shelf, loads } = shelfOf([picture('a'), picture('b')]);
    const first = shelf.figure({ planId: PLAN, place: 'reply:7', refs: ['a@1', 'b@1'] });
    document.body.append(first);
    await settle();
    [...first.querySelectorAll('button')].find((button) => button.textContent === 'Next ›')!.click();
    await settle();
    const again = shelf.figure({ planId: PLAN, place: 'reply:7', refs: ['a@1', 'b@1'] });
    expect(again).toBe(first);
    expect(again.querySelector('.plan-fig__count')!.textContent).toBe('2 of 2');
    expect(loads).toEqual([`${PLAN} a@1 light`, `${PLAN} b@1 light`]);
    // Another place is another figure.
    expect(shelf.figure({ planId: PLAN, place: 'section:what', refs: ['a@1', 'b@1'] })).not.toBe(first);
  });

  it('fetches a drawing again in the dark theme, but not a picture from a file', async () => {
    const { shelf, loads } = shelfOf([picture('home'), picture('shelf', { kind: 'picture', mediaType: 'image/png', reads: [], width: null, height: null })]);
    document.body.append(
      shelf.figure({ planId: PLAN, place: 'reply:1', refs: ['home@1'] }),
      shelf.figure({ planId: PLAN, place: 'reply:2', refs: ['shelf@1'] }),
    );
    await settle();
    document.documentElement.classList.add('dark');
    await settle();
    expect(loads).toEqual([`${PLAN} home@1 light`, `${PLAN} shelf@1 light`, `${PLAN} home@1 dark`]);
  });

  it('shows a clip with its controls, muted, never starting by itself', async () => {
    const { shelf } = shelfOf([picture('walk', { kind: 'clip', mediaType: 'video/webm', reads: [], width: null, height: null })]);
    const figure = shelf.figure({ planId: PLAN, place: 'reply:3', refs: ['walk@1'] });
    document.body.append(figure);
    await settle();
    const video = figure.querySelector('video')!;
    expect([video.controls, video.muted, video.autoplay, video.preload, video.getAttribute('aria-label')]).toEqual([true, true, false, 'metadata', 'Screen walk']);
    expect(figure.querySelector('img')).toBeNull();
  });

  it('shows a still or a clip from an object URL of its own type, and refuses one GC sent as another', async () => {
    const still = picture('shelf', { kind: 'picture', mediaType: 'image/png', reads: [], width: null, height: null });
    const walk = picture('walk', { kind: 'clip', mediaType: 'video/webm', reads: [], width: null, height: null });
    const { shelf, made, revoked } = shelfOf([still, walk, picture('home')], (one) => (one.key === 'walk' ? 'text/html' : one.mediaType === 'image/svg+xml' ? 'image/svg+xml; charset=utf-8' : one.mediaType));
    const shown = shelf.figure({ planId: PLAN, place: 'reply:1', refs: ['shelf@1'] });
    const refused = shelf.figure({ planId: PLAN, place: 'reply:2', refs: ['walk@1'] });
    const drawn = shelf.figure({ planId: PLAN, place: 'reply:3', refs: ['home@1'] });
    document.body.append(shown, refused, drawn);
    await settle();
    expect(shown.querySelector('img')!.getAttribute('src')).toMatch(/^blob:test\//u);
    expect(drawn.querySelector('img')!.getAttribute('src')).toMatch(/^blob:test\//u);
    // Each got its own object URL with its own fixed type, never what came over the wire.
    expect(made.map((blob) => blob.type).sort()).toEqual(['image/png', 'image/svg+xml']);
    expect(refused.querySelector('.plan-fig__gone')!.textContent).toBe('This picture could not be shown.');
    // Leaving revokes the object URLs it made, and nothing else.
    shelf.dispose();
    await settle();
    expect(revoked.sort()).toEqual([shown.querySelector('img')!.getAttribute('src'), drawn.querySelector('img')!.getAttribute('src')].sort());
  });

  it('says so when a picture is not in the plan, or cannot be shown', async () => {
    const { shelf } = shelfOf([picture('broken')]);
    const missing = shelf.figure({ planId: PLAN, place: 'card:k', refs: ['ghost@2'] });
    const broken = shelf.figure({ planId: PLAN, place: 'card:j', refs: ['broken@1'] });
    document.body.append(missing, broken);
    await settle();
    expect(missing.querySelector('.plan-fig__gone')!.textContent).toBe('This picture is not in the plan any more.');
    expect(broken.querySelector('.plan-fig__gone')!.textContent).toBe('This picture is gone from the plan.');
    expect(broken.querySelector('img')).toBeNull();
  });

  it('says a failure in plain owner words and never shows keys, HTTP or browser text (review M1)', async () => {
    const { shelf } = shelfOf([picture('gone'), picture('server'), picture('offline')], undefined, async (one) => {
      if (one.key === 'gone') throw new PlanClientError('picture_gone', 'picture "gone" version 1 changed after it was stored', 410);
      if (one.key === 'server') throw new PlanClientError('plan_failed', 'The request failed (500).', 500);
      throw new PlanClientError('plan_unreachable', 'GC did not answer: Failed to fetch');
    });
    const gone = shelf.figure({ planId: PLAN, place: 'card:g', refs: ['gone@1'] });
    const server = shelf.figure({ planId: PLAN, place: 'card:s', refs: ['server@1'] });
    const offline = shelf.figure({ planId: PLAN, place: 'card:o', refs: ['offline@1'] });
    document.body.append(gone, server, offline);
    await settle();
    expect(gone.querySelector('.plan-fig__gone')!.textContent).toBe('This picture is gone from the plan.');
    expect(server.querySelector('.plan-fig__gone')!.textContent).toBe('This picture could not be shown.');
    expect(offline.querySelector('.plan-fig__gone')!.textContent).toBe('GC did not answer. Check the connection and try again.');
    for (const node of [gone, server, offline]) expect(node.textContent).not.toMatch(/picture "|version|500|Failed|fetch|picture_/u);
  });

  it('tries again with Try again and when the connection comes back (review M2)', async () => {
    let serverFails = true;
    let onlineFails = true;
    let serverLoads = 0;
    let onlineLoads = 0;
    const { shelf } = shelfOf([picture('server'), picture('online')], undefined, async (one) => {
      if (one.key === 'server') {
        serverLoads += 1;
        if (serverFails) throw new PlanClientError('plan_failed', 'The request failed (500).', 500);
      } else {
        onlineLoads += 1;
        if (onlineFails) throw new PlanClientError('plan_unreachable', 'GC did not answer: Failed to fetch');
      }
      return new Blob([`<svg id="${one.key}"/>`], { type: one.mediaType });
    });
    const server = shelf.figure({ planId: PLAN, place: 'card:s', refs: ['server@1'] });
    const online = shelf.figure({ planId: PLAN, place: 'card:o', refs: ['online@1'] });
    document.body.append(server, online);
    await settle();
    expect(server.querySelector('img')).toBeNull();
    expect(online.querySelector('img')).toBeNull();
    const retry = [...server.querySelectorAll('button')].find((button) => button.textContent === 'Try again')!;
    expect(retry).toBeDefined();
    serverFails = false;
    retry.click();
    await settle();
    expect(server.querySelector('img')).not.toBeNull();
    expect(serverLoads).toBe(2);
    // Back online repaints the failed figure without a press.
    onlineFails = false;
    window.dispatchEvent(new Event('online'));
    await settle();
    expect(online.querySelector('img')).not.toBeNull();
    expect(onlineLoads).toBe(2);
  });

  it('keeps focus on a real control when Back/Next disables, and stops Play at the last picture (review H2, L3)', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const { shelf } = shelfOf([picture('a'), picture('b'), picture('c')]);
    const figure = shelf.figure({ planId: PLAN, place: 'reply:5', refs: ['a@1', 'b@1', 'c@1'], label: 'Pictures' });
    document.body.append(figure);
    await settle();
    const named = (text: string): HTMLButtonElement => [...figure.querySelectorAll('button')].find((button) => button.textContent === text) as HTMLButtonElement;
    const next = named('Next ›');
    next.focus();
    next.click();
    await settle();
    named('Next ›').focus();
    named('Next ›').click();
    await settle();
    expect(named('Next ›').disabled).toBe(true);
    expect(document.activeElement).not.toBe(document.body);
    expect(document.activeElement).toBe(named('‹ Back'));
    // The focused control still hands ArrowLeft to the figure.
    document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true }));
    await settle();
    expect(figure.querySelector('.plan-fig__count')!.textContent).toBe('2 of 3');
    // Play from 2 of 3 reaches the last and stops at once, not on the next tick.
    named('Play').click();
    expect(named('Pause').getAttribute('aria-pressed')).toBe('true');
    vi.advanceTimersByTime(PICTURE_PLAY_MS);
    expect(figure.querySelector('.plan-fig__count')!.textContent).toBe('3 of 3');
    expect(named('Play').getAttribute('aria-pressed')).toBe('false');
  });

  it('opens the large view focused, keeps focus when its Next disables, and ArrowLeft still flips (review H2)', async () => {
    const { shelf } = shelfOf([picture('a'), picture('b'), picture('c')]);
    const figure = shelf.figure({ planId: PLAN, place: 'section:what', refs: ['a@1', 'b@1', 'c@1'], label: 'What this is' });
    document.body.append(figure);
    await settle();
    [...figure.querySelectorAll('button')].find((button) => button.textContent === 'See larger')!.click();
    await settle();
    const dialog = document.querySelector<HTMLElement>('.gru-modal__card')!;
    expect(dialog.contains(document.activeElement)).toBe(true);
    expect(document.activeElement).not.toBe(document.body);
    const inDialog = (text: string): HTMLButtonElement => [...dialog.querySelectorAll('button')].find((button) => button.textContent === text) as HTMLButtonElement;
    expect(inDialog('‹ Back').disabled).toBe(true);
    expect(document.activeElement).toBe(inDialog('Next ›'));
    inDialog('Next ›').focus();
    inDialog('Next ›').click();
    await settle();
    inDialog('Next ›').click();
    await settle();
    expect(inDialog('Next ›').disabled).toBe(true);
    expect(document.activeElement).toBe(inDialog('‹ Back'));
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true }));
    await settle();
    expect(dialog.querySelector('img')!.getAttribute('alt')).toBe('Screen b');
  });
});

describe('reactions and pinned spots', () => {
  const note = (id: string, picture: string, version: number, text: string, reaction: 'like' | 'not' | 'change', spot: { x: number; y: number; number: number } | null = null): PlanNoteJson => ({
    id, from: 'owner', finding: null, research: null, text,
    on: { part: 'picture', key: picture, quote: null, occurrence: null, revision: 4, picture: { version, reaction, spot } },
    status: 'draft', addedAt: 't', sent: null, closing: null, earlier: [],
  });

  it('draws a pin for a change note, offers the three reactions in the large view, and sends the chosen reaction with the picture version', async () => {
    const notes = [note('N1', 'a', 1, 'Make this bigger.', 'change', { x: 0.25, y: 0.75, number: 2 })];
    const added: { planId: string; text: string; on: unknown }[] = [];
    const shown: string[] = [];
    const { shelf } = shelfOf([picture('a')], undefined, undefined, {
      notes: () => notes,
      addPictureNote: async (planId, text, on) => { added.push({ planId, text, on }); },
      canReact: (_planId, place) => !place.startsWith('card:') && !place.startsWith('option:'),
      revision: () => 4,
      showNote: (_planId, id) => { shown.push(id); },
    });
    const figure = shelf.figure({ planId: PLAN, place: 'section:what', refs: ['a@1'] });
    document.body.append(figure);
    await settle();
    const pin = figure.querySelector<HTMLButtonElement>('.plan-fig__pin')!;
    expect([pin.textContent, pin.getAttribute('aria-label'), pin.dataset['note']]).toEqual(['2', 'Spot 2: Make this bigger.', 'N1']);
    pin.click();
    expect(shown).toEqual(['N1']);
    [...figure.querySelectorAll('button')].find((button) => button.textContent === 'See larger')!.click();
    await settle();
    const dialog = document.querySelector<HTMLElement>('.gru-modal__card')!;
    const button = (label: string): HTMLButtonElement => [...dialog.querySelectorAll('button')].find((one) => one.textContent === label) as HTMLButtonElement;
    expect(['Yes, like this', 'Not this', 'Change this part'].map((label) => button(label).textContent)).toEqual(['Yes, like this', 'Not this', 'Change this part']);
    button('Yes, like this').click();
    await settle();
    expect(added).toEqual([{ planId: PLAN, text: 'Yes, like this.', on: { part: 'picture', key: 'a', quote: null, occurrence: null, revision: 4, picture: { version: 1, reaction: 'like', spot: null } } }]);
    button('Not this').click();
    await settle();
    expect(added[1]).toEqual({ planId: PLAN, text: 'Not this.', on: { part: 'picture', key: 'a', quote: null, occurrence: null, revision: 4, picture: { version: 1, reaction: 'not', spot: null } } });
    // Change this part: tap the picture, write a line, add it with its spot fractions.
    button('Change this part').click();
    const image = dialog.querySelector<HTMLImageElement>('img')!;
    const box = (width: number, height: number): DOMRect => ({ left: 0, top: 0, width, height, right: width, bottom: height, x: 0, y: 0, toJSON: () => ({}) }) as DOMRect;
    image.getBoundingClientRect = () => box(100, 200);
    dialog.querySelector<HTMLElement>('.plan-fig-large__stage')!.getBoundingClientRect = () => box(100, 200);
    image.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: 25, clientY: 150 }));
    const input = dialog.querySelector<HTMLTextAreaElement>('.plan-fig__react-pin-input')!;
    expect(input).toBeTruthy();
    input.value = 'Move this button here.';
    input.dispatchEvent(new Event('input'));
    button('Add to your notes').click();
    await settle();
    expect(added[2]).toEqual({ planId: PLAN, text: 'Move this button here.', on: { part: 'picture', key: 'a', quote: null, occurrence: null, revision: 4, picture: { version: 1, reaction: 'change', spot: { x: 0.25, y: 0.75 } } } });
    expect(dialog.querySelector('.plan-fig__react-status')!.textContent).toBe('Added to your notes under the Blueprint.');
  });

  it('offers no reactions on a card picture, and says why in one quiet line', async () => {
    const { shelf } = shelfOf([picture('a')], undefined, undefined, {
      notes: () => [note('N1', 'a', 1, 'Make this bigger.', 'change', { x: 0.5, y: 0.5, number: 1 })],
      addPictureNote: async () => undefined,
      canReact: (_planId, place) => !place.startsWith('card:') && !place.startsWith('option:'),
      revision: () => 4,
    });
    const figure = shelf.figure({ planId: PLAN, place: 'card:layout', refs: ['a@1'] });
    document.body.append(figure);
    await settle();
    expect(figure.querySelector('.plan-fig__pin')).toBeNull();
    [...figure.querySelectorAll('button')].find((button) => button.textContent === 'See larger')!.click();
    await settle();
    const dialog = document.querySelector<HTMLElement>('.gru-modal__card')!;
    expect(dialog.querySelector('.plan-fig__react-off')!.textContent).toBe('Picking a picture is your answer on a card. To say more about it, use the card\'s note box.');
    expect(dialog.querySelector<HTMLElement>('.plan-fig__react')!.hidden).toBe(true);
    expect(dialog.querySelector<HTMLElement>('.plan-fig__react-off')!.hidden).toBe(false);
    expect(dialog.querySelector('.plan-fig__pin')).toBeNull();
  });
});

describe('reactions and pins: focus, keyboard, resize and refusal', () => {
  const note = (id: string, picture: string, version: number, text: string, reaction: 'like' | 'not' | 'change', spot: { x: number; y: number; number: number } | null = null): PlanNoteJson => ({
    id, from: 'owner', finding: null, research: null, text,
    on: { part: 'picture', key: picture, quote: null, occurrence: null, revision: 4, picture: { version, reaction, spot } },
    status: 'draft', addedAt: 't', sent: null, closing: null, earlier: [],
  });

  it('keeps focus, announcements and typing through an action and a plan read, places a spot by keyboard, and puts the bar above the picture', async () => {
    const added: { planId: string; text: string; on: unknown }[] = [];
    const { shelf } = shelfOf([picture('a')], undefined, undefined, {
      notes: () => [],
      addPictureNote: async (planId, text, on) => { added.push({ planId, text, on }); },
      canReact: () => true,
      revision: () => 4,
    });
    const figure = shelf.figure({ planId: PLAN, place: 'section:what', refs: ['a@1'] });
    document.body.append(figure);
    await settle();
    [...figure.querySelectorAll('button')].find((button) => button.textContent === 'See larger')!.click();
    await settle();
    const dialog = document.querySelector<HTMLElement>('.gru-modal__card')!;
    const reactions = dialog.querySelector<HTMLElement>('.plan-fig-large__react')!;
    const stageEl = dialog.querySelector<HTMLElement>('.plan-fig-large__stage')!;
    // The reaction bar/quiet line is above the picture, so it is in view on open.
    expect(reactions.compareDocumentPosition(stageEl) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    const named = (label: string): HTMLButtonElement => [...dialog.querySelectorAll('button')].find((one) => one.textContent === label) as HTMLButtonElement;
    const status = dialog.querySelector<HTMLElement>('.plan-fig__react-status')!;
    expect([status.getAttribute('role'), status.tabIndex]).toEqual(['status', -1]);
    named('Yes, like this').focus();
    named('Yes, like this').click();
    await settle();
    expect(added).toHaveLength(1);
    expect(document.activeElement).toBe(status);
    expect(status.textContent).toBe('Added to your notes under the Blueprint.');
    expect([named('Yes, like this').getAttribute('aria-pressed'), named('Not this').getAttribute('aria-pressed')]).toEqual([null, null]);
    // Change this part: the stage is focusable, arrow keys move a crosshair,
    // Enter places it and focuses the line box; a plan read keeps the box and focus.
    named('Change this part').click();
    await settle();
    expect([stageEl.tabIndex, stageEl.getAttribute('role'), stageEl.classList.contains('plan-fig__stage--pinning')]).toEqual([0, 'group', true]);
    expect(document.activeElement).toBe(stageEl);
    const hint = dialog.querySelector<HTMLElement>('.plan-fig__react-hint')!;
    expect(hint.textContent).toContain('arrow keys and Enter');
    // The hint is shown once; the status line does not repeat it.
    expect(status.hidden).toBe(true);
    expect(reactions.textContent!.split('arrow keys and Enter').length - 1).toBe(1);
    const preview = dialog.querySelector<HTMLElement>('.plan-fig__pin--preview')!;
    expect([preview.textContent, preview.dataset['spot']]).toEqual(['+', undefined]);
    stageEl.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true }));
    stageEl.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }));
    stageEl.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    const input = dialog.querySelector<HTMLTextAreaElement>('.plan-fig__react-pin-input')!;
    expect(input.hidden).toBe(false);
    expect(document.activeElement).toBe(input);
    input.value = 'Bigger button here.';
    input.dispatchEvent(new Event('input'));
    // A read of the plan while typing leaves the box and its focus in place.
    shelf.refreshAll();
    await settle();
    expect(dialog.querySelector<HTMLTextAreaElement>('.plan-fig__react-pin-input')).toBe(input);
    expect([input.value, document.activeElement]).toEqual(['Bigger button here.', input]);
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, bubbles: true, cancelable: true }));
    await settle();
    expect(added[1]).toEqual({ planId: PLAN, text: 'Bigger button here.', on: { part: 'picture', key: 'a', quote: null, occurrence: null, revision: 4, picture: { version: 1, reaction: 'change', spot: { x: 0.55, y: 0.55 } } } });
    expect(document.activeElement).toBe(status);
    // Reading the plan again keeps the status message and its focus.
    shelf.refreshAll();
    await settle();
    expect(document.activeElement).toBe(status);
  });

  it('places pins after a resize through ResizeObserver, not only the open modal, and never guesses a preview number', async () => {
    const callbacks: (() => void)[] = [];
    class FakeResizeObserver {
      constructor(callback: ResizeObserverCallback) { callbacks.push(() => callback([], this as unknown as ResizeObserver)); }
      observe(): void {}
      unobserve(): void {}
      disconnect(): void {}
    }
    vi.stubGlobal('ResizeObserver', FakeResizeObserver);
    const { shelf } = shelfOf([picture('a')], undefined, undefined, {
      notes: () => [note('N1', 'a', 1, 'Make this bigger.', 'change', { x: 0.25, y: 0.75, number: 3 })],
      addPictureNote: async () => undefined,
      canReact: () => true,
      revision: () => 4,
    });
    const figure = shelf.figure({ planId: PLAN, place: 'section:what', refs: ['a@1'] });
    document.body.append(figure);
    await settle();
    const stageEl = figure.querySelector<HTMLElement>('.plan-fig__stage')!;
    const image = figure.querySelector<HTMLImageElement>('img')!;
    const rect = (width: number, height: number): DOMRect => ({ left: 0, top: 0, width, height, right: width, bottom: height, x: 0, y: 0, toJSON: () => ({}) }) as DOMRect;
    stageEl.getBoundingClientRect = () => rect(100, 200);
    image.getBoundingClientRect = () => rect(100, 200);
    for (const run of callbacks) run();
    let layer = figure.querySelector<HTMLElement>('.plan-fig__pins')!;
    expect([layer.style.width, layer.style.height]).toEqual(['100px', '200px']);
    stageEl.getBoundingClientRect = () => rect(300, 400);
    image.getBoundingClientRect = () => rect(300, 400);
    for (const run of callbacks) run();
    layer = figure.querySelector<HTMLElement>('.plan-fig__pins')!;
    expect([layer.style.width, layer.style.height]).toEqual(['300px', '400px']);
    expect(callbacks.length).toBeGreaterThan(0);
    // A preview crosshair carries no number, even when spots 1..3 exist.
    expect(figure.querySelector('.plan-fig__pin[data-spot="3"]')!.textContent).toBe('3');
    [...figure.querySelectorAll('button')].find((button) => button.textContent === 'See larger')!.click();
    await settle();
    const dialog = document.querySelector<HTMLElement>('.gru-modal__card')!;
    const largeStage = dialog.querySelector<HTMLElement>('.plan-fig-large__stage')!;
    const largeImage = dialog.querySelector<HTMLImageElement>('img')!;
    largeStage.getBoundingClientRect = () => rect(250, 500);
    largeImage.getBoundingClientRect = () => rect(250, 500);
    for (const run of callbacks) run();
    expect([dialog.querySelector<HTMLElement>('.plan-fig__pins')!.style.width, dialog.querySelector<HTMLElement>('.plan-fig__pins')!.style.height]).toEqual(['250px', '500px']);
    [...dialog.querySelectorAll('button')].find((button) => button.textContent === 'Change this part')!.click();
    const preview = dialog.querySelector<HTMLElement>('.plan-fig__pin--preview')!;
    expect([preview.textContent, preview.dataset['spot']]).toEqual(['+', undefined]);
  });

  it('closes the large view before a pin marker leads to its note, and keeps focus in the tray', async () => {
    const shown: string[] = [];
    const { shelf } = shelfOf([picture('a')], undefined, undefined, {
      notes: () => [note('N1', 'a', 1, 'Make this bigger.', 'change', { x: 0.5, y: 0.5, number: 1 })],
      addPictureNote: async () => undefined,
      canReact: () => true,
      revision: () => 4,
      showNote: (_planId, id) => { shown.push(id); },
    });
    const figure = shelf.figure({ planId: PLAN, place: 'section:what', refs: ['a@1'] });
    document.body.append(figure);
    await settle();
    [...figure.querySelectorAll('button')].find((button) => button.textContent === 'See larger')!.click();
    await settle();
    const dialog = document.querySelector<HTMLElement>('.gru-modal__card')!;
    dialog.querySelector<HTMLButtonElement>('.plan-fig__pin')!.click();
    expect(shown).toEqual(['N1']);
    expect(document.querySelector('.gru-modal')).toBeNull();
  });

  it('says GC had a problem on a plain 500, refuses reactions on an older picture version, and says archived plainly', async () => {
    const withError = shelfOf([picture('a')], undefined, undefined, {
      notes: () => [],
      addPictureNote: async () => { throw new PlanClientError('plan_failed', 'The request failed (500).', 500); },
      canReact: () => true,
      revision: () => 4,
    });
    const figure = withError.shelf.figure({ planId: PLAN, place: 'section:what', refs: ['a@1'] });
    document.body.append(figure);
    await settle();
    [...figure.querySelectorAll('button')].find((button) => button.textContent === 'See larger')!.click();
    await settle();
    const dialog = document.querySelector<HTMLElement>('.gru-modal__card')!;
    [...dialog.querySelectorAll('button')].find((button) => button.textContent === 'Yes, like this')!.click();
    await settle();
    expect(dialog.querySelector('.plan-fig__react-error')!.textContent).toBe('GC had a problem. Try again.');
    expect(dialog.textContent).not.toContain('500');
    document.querySelector<HTMLButtonElement>('.gru-modal__close')!.click();
    await settle();

    const old = shelfOf([picture('a'), picture('a', { version: 2 })], undefined, undefined, {
      notes: () => [], addPictureNote: async () => undefined, canReact: () => true, revision: () => 4,
    });
    const oldFigure = old.shelf.figure({ planId: PLAN, place: 'section:what', refs: ['a@1'] });
    document.body.append(oldFigure);
    await settle();
    [...oldFigure.querySelectorAll('button')].find((button) => button.textContent === 'See larger')!.click();
    await settle();
    const oldDialog = document.querySelector<HTMLElement>('.gru-modal__card')!;
    expect(oldDialog.querySelector('.plan-fig__react-off')!.textContent).toBe('This is an older version of the picture. React on the latest version.');
    expect(oldDialog.querySelector<HTMLElement>('.plan-fig__react')!.hidden).toBe(true);
    document.querySelector<HTMLButtonElement>('.gru-modal__close')!.click();
    await settle();

    const archived = shelfOf([picture('a')], undefined, undefined, {
      notes: () => [], addPictureNote: async () => undefined, canReact: () => false,
      reactOffWords: () => 'This plan is archived: reactions are read only.', revision: () => 4,
    });
    const archivedFigure = archived.shelf.figure({ planId: PLAN, place: 'section:what', refs: ['a@1'] });
    document.body.append(archivedFigure);
    await settle();
    [...archivedFigure.querySelectorAll('button')].find((button) => button.textContent === 'See larger')!.click();
    await settle();
    expect(document.querySelector('.plan-fig__react-off')!.textContent).toBe('This plan is archived: reactions are read only.');
  });
});

describe('a decision board\'s pictures (#745 review)', () => {
  it('fetch an option\'s picture only once its tile is on screen, so a phone showing one option loads only that one', async () => {
    const watched: { readonly target: Element; readonly fire: (on: boolean) => void }[] = [];
    class SeenObserver {
      constructor(private readonly callback: IntersectionObserverCallback) {}
      observe(target: Element): void {
        watched.push({ target, fire: (on) => this.callback([{ target, isIntersecting: on } as IntersectionObserverEntry], this as never) });
      }
      disconnect(): void {}
      unobserve(): void {}
      takeRecords(): IntersectionObserverEntry[] { return []; }
    }
    vi.stubGlobal('IntersectionObserver', SeenObserver);
    try {
      const { shelf, loads } = shelfOf([picture('list'), picture('grid')]);
      const list = shelf.tile({ planId: PLAN, place: 'board:board-layout:list', refs: ['list@1'], label: 'A list' });
      const grid = shelf.tile({ planId: PLAN, place: 'board:board-layout:grid', refs: ['grid@1'], label: 'A grid' });
      document.body.append(list.picture, list.larger, grid.picture, grid.larger);
      await settle();
      expect(loads).toEqual([]);
      watched.find((entry) => entry.target.contains(list.picture) || list.picture.contains(entry.target))!.fire(true);
      await settle();
      expect(loads).toEqual([`${PLAN} list@1 light`]);
      expect(list.picture.querySelector('img')?.getAttribute('src')).toMatch(/^blob:/u);
      // The large view loads what it shows at once.
      grid.larger.click();
      await settle();
      expect(loads).toEqual([`${PLAN} list@1 light`, `${PLAN} grid@1 light`]);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe('an option\'s tile', () => {
  it('gives the picture alone for the option\'s button, its words leading with the title, and See larger, with how many, that opens all', async () => {
    const { shelf } = shelfOf([picture('list'), picture('list-empty')]);
    const tile = shelf.tile({ planId: PLAN, place: 'option:look:list', refs: ['list@1', 'list-empty@1'], label: 'A list' });
    const button = document.createElement('button');
    button.append(tile.picture);
    document.body.append(button, tile.larger);
    await settle();
    // Nothing in it a screen reader reads twice, nothing to press inside a button.
    expect([tile.picture.tagName, tile.picture.querySelector('.plan-fig__stage')!.getAttribute('aria-hidden')]).toEqual(['SPAN', 'true']);
    expect(tile.picture.querySelectorAll('button, figcaption, [role="status"]').length).toBe(0);
    expect(document.getElementById(tile.describedBy)!.textContent).toBe('Screen list. What list is for. The screen says: list heading. Add an item.');
    expect([tile.larger.textContent, tile.larger.getAttribute('aria-label')]).toEqual(['See larger · 2 pictures', 'See larger: A list, 2 pictures']);
    const one = shelf.tile({ planId: PLAN, place: 'option:look:grid', refs: ['list@1'], label: 'A grid' });
    expect([one.larger.textContent, one.larger.getAttribute('aria-label')]).toEqual(['See larger · 1 picture', 'See larger: A grid, 1 picture']);
    // A tap on the picture is the tile's: it opens nothing.
    tile.picture.querySelector('img')!.click();
    expect(document.querySelector('.plan-fig-large')).toBeNull();
    tile.larger.click();
    await settle();
    expect(document.querySelector('.plan-fig-large img')!.getAttribute('alt')).toBe('Screen list');
    // The same parts when the deck draws again; the figure elsewhere is another.
    expect(shelf.tile({ planId: PLAN, place: 'option:look:list', refs: ['list@1', 'list-empty@1'], label: 'A list' }).picture).toBe(tile.picture);
    expect(shelf.figure({ planId: PLAN, place: 'option:look:list', refs: ['list@1', 'list-empty@1'] })).not.toBe(tile.picture);
  });

  it('keeps the tile on its own picture when its larger view flips (review L2)', async () => {
    const { shelf } = shelfOf([picture('a'), picture('b')]);
    const tile = shelf.tile({ planId: PLAN, place: 'option:look:x', refs: ['a@1', 'b@1'], label: 'A' });
    const button = document.createElement('button');
    button.append(tile.picture);
    document.body.append(button, tile.larger);
    await settle();
    const tileAlt = (): string | null => tile.picture.querySelector('img')!.getAttribute('alt');
    const tileWords = (): string => document.getElementById(tile.describedBy)!.textContent ?? '';
    expect(tileAlt()).toBe('Screen a');
    const wordsBefore = tileWords();
    tile.larger.click();
    await settle();
    const dialog = document.querySelector<HTMLElement>('.gru-modal')!;
    [...dialog.querySelectorAll('button')].find((node) => node.textContent === 'Next ›')!.click();
    await settle();
    expect(dialog.querySelector('img')!.getAttribute('alt')).toBe('Screen b');
    dialog.querySelector<HTMLButtonElement>('.gru-modal__close')!.click();
    await settle();
    expect(tileAlt()).toBe('Screen a');
    expect(tileWords()).toBe(wordsBefore);
  });

  it('shows a clip on a card as a silent preview inside the option button, and plays it in the large view (review M3)', async () => {
    const { shelf } = shelfOf([picture('walk', { kind: 'clip', mediaType: 'video/webm', reads: [], width: null, height: null })]);
    const tile = shelf.tile({ planId: PLAN, place: 'option:k:clip', refs: ['walk@1'], label: 'The clip' });
    const button = document.createElement('button');
    button.append(tile.picture);
    document.body.append(button, tile.larger);
    await settle();
    const preview = tile.picture.querySelector('video')!;
    expect([preview.controls, preview.hasAttribute('controls'), preview.tabIndex]).toEqual([false, false, -1]);
    expect(preview.getAttribute('aria-hidden')).toBe('true');
    expect(tile.picture.querySelectorAll('[controls], [tabindex="0"], button').length).toBe(0);
    tile.larger.click();
    await settle();
    const large = document.querySelector<HTMLVideoElement>('.plan-fig-large video')!;
    expect(large.controls).toBe(true);
    expect(large.hasAttribute('controls')).toBe(true);
  });
});

describe('the client', () => {
  it('fetches a version in a theme, and takes only what a picture may be', async () => {
    const seen: string[] = [];
    const answer = (type: string, status = 200) => new PlanClient({
      token: 't', host: 'gc.test',
      fetch: async (input) => {
        seen.push(String(input));
        return status === 200
          ? new Response('<svg/>', { status, headers: { 'content-type': type } })
          : new Response(JSON.stringify({ error: 'picture_gone', detail: 'gone' }), { status, headers: { 'content-type': 'application/json' } });
      },
    });
    const blob = await answer('image/svg+xml; charset=utf-8').picture(PLAN, 'front', 2, 'dark');
    expect(blob.type).toBe('image/svg+xml');
    expect(seen).toEqual([`https://gc.test/api/plans/${PLAN}/pictures/front/2?theme=dark`]);
    await expect(answer('text/html').picture(PLAN, 'home', 1, 'light')).rejects.toMatchObject({ code: 'picture_unsupported' });
    await expect(answer('application/json', 410).picture(PLAN, 'home', 1, 'light')).rejects.toMatchObject({ code: 'picture_gone', status: 410 });
  });

  it('says a message with a picture or clip, and fetches an owner attachment as its own fixed blob type', async () => {
    const seen: { url: string; body: unknown }[] = [];
    const client = new PlanClient({
      token: 't', host: 'gc.test',
      fetch: async (input, init) => {
        const url = String(input);
        seen.push({ url, body: init?.body === undefined ? undefined : JSON.parse(String(init.body)) });
        if (url.endsWith('/messages')) return new Response(JSON.stringify({ message: { id: 7 }, turn: { state: 'queued', partial: '' } }), { status: 202, headers: { 'content-type': 'application/json' } });
        if (url.endsWith('/messages/7/media')) return new Response(new Uint8Array([1, 2, 3]), { status: 200, headers: { 'content-type': 'image/png' } });
        return new Response(JSON.stringify({ error: 'media_gone', detail: 'This file is gone from the plan.' }), { status: 410, headers: { 'content-type': 'application/json' } });
      },
    });
    await client.sayWithMedia(PLAN, { text: '', name: 'shelf.png', content_base64: 'AQID' });
    expect(seen[0]).toEqual({ url: `https://gc.test/api/plans/${PLAN}/messages`, body: { text: '', media: { content_base64: 'AQID', name: 'shelf.png' } } });
    const blob = await client.mediaMessage(PLAN, 7);
    expect([blob.type, blob.size]).toEqual(['image/png', 3]);
    expect(seen[1]?.url).toBe(`https://gc.test/api/plans/${PLAN}/messages/7/media`);
    await expect(client.mediaMessage(PLAN, 8)).rejects.toMatchObject({ code: 'media_gone', status: 410 });
  });
});
