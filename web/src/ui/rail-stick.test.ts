// @vitest-environment happy-dom

import { afterEach, describe, expect, it, vi } from 'vitest';
import { RAIL_SETTLE_EVENT, RailStick, railStickPlan, settleRail, type RailStickGeometry } from './rail-stick.js';

/**
 * The crew rail rides the page in the cockpit, with no scroll window of its
 * own (owner, 2026-12-20): pinned when it fits, and when it is taller than
 * the window, held at its foot going down and at its top going up.
 */

/** 1440×900 with the measured command bar (67px) and the cockpit's 16px
 * page foot: the rail holds its top at 79px and its foot at 884px. */
const base: RailStickGeometry = {
  viewport: 900,
  topGap: 79,
  footGap: 16,
  railHeight: 1300,
  areaTop: 99,
  areaHeight: 2600,
  railTop: 99,
  direction: 'down',
};

describe('railStickPlan: which edge holds the rail, and where it sits in its column', () => {
  it('a rail that fits the window is left to the stylesheet, pinned under the command bar', () => {
    expect(railStickPlan({ ...base, railHeight: 805 })).toEqual({ mode: 'off' });
    expect(railStickPlan({ ...base, railHeight: 806 }).mode).toBe('down');
  });

  it('a rail that is the tallest pane sets its column\'s height and has nowhere to move', () => {
    expect(railStickPlan({ ...base, areaHeight: 1300 })).toEqual({ mode: 'off' });
    expect(railStickPlan({ ...base, areaHeight: 1000 })).toEqual({ mode: 'off' });
  });

  it('going down, it keeps its place and its foot holds at the window\'s foot, less the page\'s foot gap', () => {
    expect(railStickPlan({ ...base, railTop: 599 })).toEqual({ mode: 'down', marginTop: 500, top: 900 - 16 - 1300 });
  });

  it('going up, it keeps its place and its top holds at the top gap, from its column\'s end', () => {
    // Room in the column: 2600 − 1300 = 1300; it sits 500 down, so 800 above the end.
    expect(railStickPlan({ ...base, railTop: 599, direction: 'up' })).toEqual({ mode: 'up', marginBottom: 800, bottom: 900 - 79 - 1300 });
  });

  it('never places the rail outside its column', () => {
    expect(railStickPlan({ ...base, railTop: 0 })).toMatchObject({ marginTop: 0 });
    expect(railStickPlan({ ...base, railTop: 9999 })).toMatchObject({ marginTop: 1300 });
    expect(railStickPlan({ ...base, railTop: 9999, direction: 'up' })).toMatchObject({ marginBottom: 0 });
  });
});

describe('RailStick: the controller that applies the plan', () => {
  afterEach(() => {
    document.body.replaceChildren();
    vi.restoreAllMocks();
  });

  /** A rail, its grid and the board beside it, with the sizes a test sets. */
  function mount(sizes: { rail: number; board: number; railTop: number; matches?: boolean }) {
    const area = document.createElement('div');
    const board = document.createElement('section');
    const rail = document.createElement('aside');
    area.append(board, rail);
    document.body.append(area);
    Object.defineProperty(rail, 'offsetHeight', { configurable: true, get: () => sizes.rail });
    Object.defineProperty(board, 'offsetHeight', { configurable: true, get: () => sizes.board });
    vi.spyOn(rail, 'getBoundingClientRect').mockImplementation(() => ({ top: sizes.railTop - window.scrollY } as DOMRect));
    vi.spyOn(area, 'getBoundingClientRect').mockImplementation(() => ({ top: 99 - window.scrollY } as DOMRect));
    Object.defineProperty(document.documentElement, 'clientHeight', { configurable: true, get: () => 900 });
    const listeners: (() => void)[] = [];
    const active = {
      get matches() { return sizes.matches ?? true; },
      addEventListener: (_type: 'change', listener: () => void) => { listeners.push(listener); },
    };
    const stick = new RailStick({ rail, area, panes: [board], view: window, active, topGap: () => 79, footGap: () => 16 });
    return { rail, stick, flipWidth: () => { for (const listener of listeners) listener(); } };
  }

  function scrollTo(y: number): void {
    Object.defineProperty(window, 'scrollY', { configurable: true, get: () => y });
    window.dispatchEvent(new Event('scroll'));
  }

  it('a tall rail goes down-held from the start; the page turning up holds it by its top instead', () => {
    scrollTo(0);
    const sizes = { rail: 1300, board: 2600, railTop: 99 };
    const { rail } = mount(sizes);
    expect(rail.dataset.stick).toBe('down');
    expect(rail.style.getPropertyValue('--rail-stick-offset')).toBe('0px');
    expect(rail.style.getPropertyValue('--rail-stick-inset')).toBe(`${900 - 16 - 1300}px`);
    // Down the page: the rail now sits 1000px into its column.
    sizes.railTop = 1099;
    scrollTo(1500);
    expect(rail.dataset.stick).toBe('down');
    // The turn: held where it is, by its top.
    scrollTo(1400);
    expect(rail.dataset.stick).toBe('up');
    expect(rail.style.getPropertyValue('--rail-stick-offset')).toBe(`${2600 - 1300 - 1000}px`);
    expect(rail.style.getPropertyValue('--rail-stick-inset')).toBe(`${900 - 79 - 1300}px`);
  });

  it('a rail that fits, or a narrower window, leaves the stylesheet in charge', () => {
    scrollTo(0);
    const sizes = { rail: 700, board: 2600, railTop: 99, matches: true };
    const { rail, stick, flipWidth } = mount(sizes);
    expect(rail.dataset.stick).toBeUndefined();
    sizes.rail = 1300;
    stick.sync();
    expect(rail.dataset.stick).toBe('down');
    sizes.matches = false;
    flipWidth();
    expect(rail.dataset.stick).toBeUndefined();
    expect(rail.style.getPropertyValue('--rail-stick-offset')).toBe('');
    expect(rail.style.getPropertyValue('--rail-stick-inset')).toBe('');
  });

  it('a rail that changed height settles at once when asked, before a scroll into view reads it', () => {
    scrollTo(0);
    const sizes = { rail: 2000, board: 2600, railTop: 99 };
    const { rail } = mount(sizes);
    expect(rail.style.getPropertyValue('--rail-stick-inset')).toBe(`${900 - 16 - 2000}px`);
    // "Show fewer" took 700px of rows away.
    sizes.rail = 1300;
    const child = document.createElement('button');
    rail.append(child);
    settleRail(child);
    expect(rail.style.getPropertyValue('--rail-stick-inset')).toBe(`${900 - 16 - 1300}px`);
    expect(RAIL_SETTLE_EVENT).toBe('gru:rail-settle');
  });
});
