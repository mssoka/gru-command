// @vitest-environment happy-dom

import { afterEach, describe, expect, it, vi } from 'vitest';
import { watchBannerHeight, watchChromeHeight } from './chrome-height.js';

/** A bar whose drawn height the test sets, and the ResizeObserver it gets. */
function setup(): { bar: HTMLElement; root: HTMLElement; setHeight: (px: number) => void; resize: () => void } {
  let height = 0;
  let observed: (() => void) | null = null;
  vi.stubGlobal('ResizeObserver', class {
    constructor(callback: () => void) { observed = callback; }
    observe(): void { /* the test calls resize() */ }
    disconnect(): void { /* nothing to let go */ }
  });
  const bar = document.createElement('header');
  Object.defineProperty(bar, 'offsetHeight', { get: () => height });
  const root = document.createElement('div');
  return {
    bar,
    root,
    setHeight: (px) => { height = px; },
    resize: () => { if (observed === null) throw new Error('no ResizeObserver was made'); observed(); },
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('watchChromeHeight: the top bar\'s height for what sits under it (#693)', () => {
  it('writes the bar\'s height at once and again whenever the bar changes size', () => {
    const { bar, root, setHeight, resize } = setup();
    setHeight(63);
    watchChromeHeight(bar, root);
    expect(root.style.getPropertyValue('--chrome-h')).toBe('63px');
    // The picker takes a row of its own: the bar is taller.
    setHeight(113);
    resize();
    expect(root.style.getPropertyValue('--chrome-h')).toBe('113px');
  });

  it('leaves the fallback alone while the bar is not drawn, and the returned measure reads it again', () => {
    const { bar, root, setHeight } = setup();
    const measure = watchChromeHeight(bar, root);
    expect(root.style.getPropertyValue('--chrome-h')).toBe('');
    setHeight(159);
    measure();
    expect(root.style.getPropertyValue('--chrome-h')).toBe('159px');
  });
});

describe('watchBannerHeight: the banners above the console, for the sticky crew rail', () => {
  it('writes the stack\'s height at once, again when a banner comes or goes, and 0px when none shows', () => {
    const { bar: stack, root, setHeight, resize } = setup();
    setHeight(0);
    watchBannerHeight(stack, root);
    expect(root.style.getPropertyValue('--banners-h')).toBe('0px');
    // "Connecting to Gru…" shows.
    setHeight(46);
    resize();
    expect(root.style.getPropertyValue('--banners-h')).toBe('46px');
    // A second banner stacks under it.
    setHeight(100);
    resize();
    expect(root.style.getPropertyValue('--banners-h')).toBe('100px');
    // Both clear.
    setHeight(0);
    resize();
    expect(root.style.getPropertyValue('--banners-h')).toBe('0px');
  });
});
