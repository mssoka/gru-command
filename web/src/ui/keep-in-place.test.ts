// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { anchorIn, keepAnchor, PointerPlace, scrollNodeBy } from './keep-in-place.js';

/**
 * Keeping what the owner's hand or eyes are on in place (#693): the
 * anchor under the pointer or with the focus, found again after a redraw
 * by its node or its key, and the page scrolled by as far as it moved.
 * happy-dom lays nothing out, so where things stand is set by hand here;
 * the browser tests (web/e2e/plan-challenge.spec.ts) measure the real page.
 */

afterEach(() => {
  document.body.replaceChildren();
});

/** A box whose top is what `tops` says next. */
function box(key: string, tops: number[]): HTMLElement {
  const node = document.createElement('div');
  node.dataset['anchor'] = key;
  node.getBoundingClientRect = () => ({ top: tops.length > 1 ? tops.shift()! : tops[0]! } as DOMRect);
  return node;
}

/** A scroller that scrolls between 0 and `max`. */
function scroller(at: number, max: number): HTMLElement {
  const node = document.createElement('div');
  let top = at;
  Object.defineProperty(node, 'scrollTop', { get: () => top, set: (value: number) => { top = Math.max(0, Math.min(max, value)); } });
  return node;
}

describe('keep in place', () => {
  it('takes the anchor under the pointer, else the one with the focus, by its nearest data-anchor in the root, and none outside it', () => {
    const root = document.createElement('div');
    const blueprint = box('blueprint', [300]);
    const button = document.createElement('button');
    blueprint.append(button);
    const pile = box('challenge-pile', [100]);
    const stop = document.createElement('button');
    pile.append(stop);
    root.append(pile, blueprint);
    const outside = document.createElement('button');
    document.body.append(root, outside);
    document.elementFromPoint = () => button;
    expect(anchorIn(root, { x: 5, y: 5 }, stop)).toMatchObject({ node: blueprint, key: 'blueprint', top: 300 });
    expect(anchorIn(root, null, stop)).toMatchObject({ node: pile, key: 'challenge-pile', top: 100 });
    document.elementFromPoint = () => outside;
    expect([anchorIn(root, { x: 5, y: 5 }, outside), anchorIn(root, null, null)]).toEqual([null, null]);
  });

  it('scrolls the page by as far as the anchor moved, finds a node drawn anew by its key, and says what the page could not follow', () => {
    const root = document.createElement('div');
    const blueprint = box('blueprint', [300, 540]);
    root.append(blueprint);
    document.body.append(root);
    document.elementFromPoint = () => blueprint;
    // A card came in above it: it went down by 240, the page follows.
    const page = scroller(400, 5000);
    expect([keepAnchor(root, anchorIn(root, { x: 1, y: 1 }), page), page.scrollTop]).toEqual([0, 640]);
    // Drawn anew: the new node with the same key is the one put back.
    const card = box('card:quick-add', [200]);
    root.replaceChildren(card);
    const anchor = anchorIn(root, null, card);
    root.replaceChildren(box('card:quick-add', [150]));
    // It went up by 50, near the top of the page: 30 could not be followed.
    const top = scroller(20, 5000);
    expect([keepAnchor(root, anchor, top), top.scrollTop]).toEqual([-30, 0]);
    // Nothing moved, or no anchor: the page stays.
    expect([keepAnchor(root, null, top), keepAnchor(root, { node: card, key: 'gone', top: 0 }, top)]).toEqual([0, 0]);
  });

  it('brings a panel in by the box that scrolls it first, and the page for the rest', () => {
    const pane = scroller(50, 300);
    pane.style.overflowY = 'auto';
    Object.defineProperty(pane, 'scrollHeight', { get: () => 1000 });
    Object.defineProperty(pane, 'clientHeight', { get: () => 700 });
    const panel = document.createElement('div');
    pane.append(panel);
    document.body.append(pane);
    const page = vi.spyOn(window, 'scrollBy').mockImplementation(() => undefined);
    // 200 down: the pane can go 250 further, so the page stays.
    scrollNodeBy(panel, 200);
    expect([pane.scrollTop, page.mock.calls]).toEqual([250, []]);
    // 120 more: the pane goes its last 50, the page the other 70.
    scrollNodeBy(panel, 120);
    expect([pane.scrollTop, page.mock.calls]).toEqual([300, [[0, 70]]]);
  });

  it('scrolls the box the anchor scrolls in, a chapter inside the root, before the page', () => {
    const root = document.createElement('div');
    const chapter = scroller(100, 2000);
    chapter.style.overflowY = 'auto';
    Object.defineProperty(chapter, 'scrollHeight', { get: () => 2400 });
    Object.defineProperty(chapter, 'clientHeight', { get: () => 400 });
    const words = box('blueprint', [300, 420]);
    chapter.append(words);
    root.append(chapter);
    document.body.append(root);
    document.elementFromPoint = () => words;
    const before = document.documentElement.scrollTop;
    // A card came in above the chapter: its words went down by 120.
    expect([keepAnchor(root, anchorIn(root, { x: 1, y: 1 })), chapter.scrollTop, document.documentElement.scrollTop]).toEqual([0, 220, before]);
  });

  it('remembers where the pointer or finger was, and forgets a mouse that left', () => {
    const root = document.createElement('div');
    document.body.append(root);
    const place = new PointerPlace(root);
    root.dispatchEvent(new PointerEvent('pointermove', { clientX: 10, clientY: 20, pointerType: 'mouse' }));
    expect(place.point).toEqual({ x: 10, y: 20 });
    root.dispatchEvent(new PointerEvent('pointerleave', { pointerType: 'mouse' }));
    expect(place.point).toBeNull();
    root.dispatchEvent(new PointerEvent('pointerdown', { clientX: 30, clientY: 40, pointerType: 'touch' }));
    root.dispatchEvent(new PointerEvent('pointerleave', { pointerType: 'touch' }));
    expect(place.point).toEqual({ x: 30, y: 40 });
  });
});
