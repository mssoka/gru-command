// @vitest-environment happy-dom
import { describe, expect, it } from 'vitest';
import { paintRoomTabCounts, tabCountWords } from './room-tab-counts.js';

function nav(): HTMLElement {
  const bar = document.createElement('nav');
  bar.className = 'room-tabs';
  bar.innerHTML = '<a class="room-tabs__tab" href="/plan" data-room="plan"><span class="room-tabs__name">PLAN</span></a>'
    + '<a class="room-tabs__tab" href="/" data-room="build" aria-current="page"><span class="room-tabs__name">BUILD</span></a>';
  return bar;
}

describe('the counts on the PLAN and BUILD tabs', () => {
  it('puts a coral count on each tab with something waiting, heard with the tab\'s name, and none at zero', () => {
    const bar = nav();
    const plan = bar.querySelector<HTMLElement>('[data-room="plan"]')!;
    const build = bar.querySelector<HTMLElement>('[data-room="build"]')!;
    paintRoomTabCounts(bar, { plan: 1, build: 3 });
    expect([plan.textContent, build.textContent]).toEqual(['PLAN1, 1 waits on you', 'BUILD3, 3 wait on you']);
    expect(plan.querySelector('.room-tabs__count-n')!.getAttribute('aria-hidden')).toBe('true');
    // Answered in PLAN: both lower at once; the badge is the same node.
    const badge = build.querySelector('.room-tabs__count');
    paintRoomTabCounts(bar, { plan: 0, build: 2 });
    expect([plan.querySelector('.room-tabs__count'), build.querySelector('.room-tabs__count') === badge, build.textContent]).toEqual([null, true, 'BUILD2, 2 wait on you']);
    paintRoomTabCounts(bar, { plan: 0, build: 0 });
    expect(bar.querySelectorAll('.room-tabs__count')).toHaveLength(0);
    expect([tabCountWords(1), tabCountWords(4)]).toEqual(['1 waits on you', '4 wait on you']);
  });
});
