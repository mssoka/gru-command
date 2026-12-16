// @vitest-environment happy-dom

import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

/**
 * The PLAN and BUILD tabs (#693) as both pages write them: a nav of their
 * own in the top bar, right after the brand and outside it, the same two
 * links on both pages, and only which one is current differs. (vitest's web
 * root is the workspace dir, so the pages are cwd-relative.)
 */

function bar(page: 'index.html' | 'plan.html'): HTMLElement {
  const doc = new DOMParser().parseFromString(readFileSync(page, 'utf8'), 'text/html');
  const found = doc.getElementById('command-bar');
  if (found === null) throw new Error(`${page}: no #command-bar`);
  return found;
}

function tabs(page: 'index.html' | 'plan.html'): HTMLElement {
  const nav = bar(page).querySelector<HTMLElement>(':scope > nav.room-tabs');
  if (nav === null) throw new Error(`${page}: no nav.room-tabs directly in the bar`);
  return nav;
}

describe('the PLAN and BUILD tabs in the top bar (#693)', () => {
  for (const page of ['index.html', 'plan.html'] as const) {
    it(`${page}: the tabs are the bar's own nav right after the brand, which keeps only the logo and the title`, () => {
      const top = bar(page);
      const brand = top.querySelector(':scope > .command-bar__brand')!;
      expect(brand.nextElementSibling?.matches('nav.room-tabs[aria-label="Rooms"]')).toBe(true);
      expect([...brand.children].map((child) => child.className)).toEqual(['command-bar__logo', 'command-bar__title']);
      expect(brand.querySelector('nav, a')).toBeNull();
      expect(top.querySelectorAll('nav[aria-label="Rooms"]')).toHaveLength(1);
    });
  }

  it('each tab is a plain link with a hidden icon and its name, the same on both pages; only the current one differs', () => {
    const read = (page: 'index.html' | 'plan.html') => [...tabs(page).querySelectorAll('a')].map((link) => ({
      href: link.getAttribute('href'),
      room: link.dataset.room,
      icon: link.querySelector('.room-tabs__icon[aria-hidden="true"]')?.textContent,
      name: link.querySelector('.room-tabs__name')?.textContent,
      current: link.getAttribute('aria-current'),
    }));
    expect(read('index.html')).toEqual([
      { href: '/plan', room: 'plan', icon: '🗺️', name: 'PLAN', current: null },
      { href: '/', room: 'build', icon: '🛠️', name: 'BUILD', current: 'page' },
    ]);
    expect(read('plan.html')).toEqual([
      { href: '/plan', room: 'plan', icon: '🗺️', name: 'PLAN', current: 'page' },
      { href: '/', room: 'build', icon: '🛠️', name: 'BUILD', current: null },
    ]);
    const withoutCurrent = (page: 'index.html' | 'plan.html'): string => {
      const copy = tabs(page).cloneNode(true) as HTMLElement;
      for (const link of copy.querySelectorAll('a')) link.removeAttribute('aria-current');
      return copy.outerHTML;
    };
    expect(withoutCurrent('plan.html')).toBe(withoutCurrent('index.html'));
  });

  it('nothing in either page or the stylesheets still names the old switch under the title', () => {
    for (const file of ['index.html', 'plan.html', 'src/styles/components.css', 'src/styles/plan-room.css']) {
      const text = readFileSync(file, 'utf8');
      expect(text, file).not.toMatch(/room-switch|command-bar__names/u);
    }
  });
});
