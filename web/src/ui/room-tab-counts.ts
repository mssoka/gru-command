/**
 * Counts on the PLAN and BUILD tabs (owner ruling 2026-12-19, option A of
 * `.lavish/plan-for-you/plan-for-you.html`): coral, on both pages' tabs,
 * from BUILD's FOR YOU rows (lib/plan-for-you.ts `roomCounts`). PLAN counts
 * what waits in plans; BUILD its whole band, plans included. No badge at
 * zero. A screen reader hears the count with the tab's name; a change is
 * said once by the page's band, never by the tabs.
 */

import '../styles/room-tab-counts.css';

import type { RoomCounts } from '../lib/plan-for-you.js';
import { el } from './dom.js';

/** "1 waits on you" / "3 wait on you". */
export function tabCountWords(count: number): string {
  return `${count} ${count === 1 ? 'waits' : 'wait'} on you`;
}

/** Paint the counts on the tabs of `nav` (the bar's `nav.room-tabs`). */
export function paintRoomTabCounts(nav: HTMLElement, counts: Pick<RoomCounts, 'plan' | 'build'>): void {
  for (const tab of nav.querySelectorAll<HTMLAnchorElement>('a.room-tabs__tab[data-room]')) {
    const room = tab.dataset['room'];
    const count = room === 'plan' ? counts.plan : room === 'build' ? counts.build : 0;
    let badge = tab.querySelector<HTMLElement>(':scope > .room-tabs__count');
    if (count <= 0) {
      badge?.remove();
      continue;
    }
    if (badge === null) {
      badge = el('span', 'room-tabs__count');
      const shown = el('span', 'room-tabs__count-n');
      shown.setAttribute('aria-hidden', 'true');
      badge.append(shown, el('span', 'room-tabs__count-said'));
      tab.append(badge);
    }
    badge.querySelector<HTMLElement>('.room-tabs__count-n')!.textContent = String(count);
    badge.querySelector<HTMLElement>('.room-tabs__count-said')!.textContent = `, ${tabCountWords(count)}`;
  }
}
