import { writeFileSync } from 'node:fs';
import { expect, test, type Page } from '@playwright/test';
import { AUTH, MOCK_BASE, boardMode, fakeGiphy, pair } from './break-room-fixture.js';

/**
 * BUILD has one scrollbar: the page's (owner, 2026-12-20: "why do we have
 * numerous scroll bars? that is confusing what am I scrolling? … the
 * minion gif is barely visible and needs it own scroll?"). The mock's
 * `busy-rail` board is a busy install's: a crew of 24, three repositories
 * and the Break Room with its GIF. And no brain button where Gru's chat is
 * the left pane ("remove the brain button. we already have gru always on
 * the left."; "at least on the desktop").
 */

/** Every element outside Gru's chat whose own vertical scrollbar can show:
 * overflow auto or scroll, with more to scroll than it shows. */
async function innerScrollers(page: Page): Promise<string[]> {
  return page.evaluate(() => [...document.querySelectorAll<HTMLElement>('body *')]
    .filter((node) => !node.closest('#chat-main-mount, #chat-sheet, #chat-view'))
    .filter((node) => {
      const style = getComputedStyle(node);
      return (style.overflowY === 'auto' || style.overflowY === 'scroll') && node.scrollHeight > node.clientHeight + 1 && node.getClientRects().length > 0;
    })
    .map((node) => `${node.tagName.toLowerCase()}${node.id === '' ? '' : `#${node.id}`}.${[...node.classList].join('.')} ${node.scrollHeight}/${node.clientHeight}`));
}

/** Where a box sits against the window. */
async function boxIn(page: Page, selector: string): Promise<{ top: number; bottom: number; left: number; right: number; vh: number }> {
  return page.locator(selector).evaluate((node) => {
    const rect = node.getBoundingClientRect();
    return { top: rect.top, bottom: rect.bottom, left: rect.left, right: rect.right, vh: document.documentElement.clientHeight };
  });
}

/** Wait until the page's scroll has stopped moving. */
async function settledScroll(page: Page): Promise<void> {
  let last = Number.NaN;
  await expect.poll(async () => {
    const now = await page.evaluate(() => new Promise<number>((resolve) => {
      requestAnimationFrame(() => requestAnimationFrame(() => resolve(Math.round(window.scrollY))));
    }));
    const still = now === last;
    last = now;
    return still;
  }).toBe(true);
}

/** Wheel the page down with real wheel events over `x, y` to its end. A
 * wheel call does not wait for the scroll, so each step waits for it. */
async function wheelToEnd(page: Page, x: number, y: number, deltaY: number): Promise<void> {
  await page.mouse.move(x, y);
  for (let step = 0; step < 80; step += 1) {
    const atEnd = await page.evaluate(() => window.scrollY + document.documentElement.clientHeight >= document.documentElement.scrollHeight - 1);
    if (atEnd) return;
    await page.mouse.wheel(0, deltaY);
    await settledScroll(page);
  }
  throw new Error('the wheel never brought the page to its end');
}

test.describe('BUILD has one scrollbar', () => {
  test.beforeEach(async ({ page }) => {
    const reset = await page.request.post(`${MOCK_BASE}/__reset`, { headers: AUTH });
    expect(reset.ok()).toBe(true);
    await boardMode(page, 'busy-rail');
  });

  test.afterEach(async ({ page }) => {
    await boardMode(page, 'default');
  });

  test('a crew of 24 with the Break Room: nothing outside Gru\'s chat scrolls but the page, at every width, folded, opened and on TRANSCRIPTS', async ({ page }) => {
    await fakeGiphy(page);
    await page.setViewportSize({ width: 1440, height: 900 });
    await pair(page);
    await expect(page.locator('#rail-agents-count')).toHaveText('24');
    await expect(page.locator('#board-break-room .break-room__credit')).toHaveText('Waiting Minions GIF · Fake Studio');
    const crewAll = page.locator('#board-agents [data-section="crew-all"]');
    for (const [width, height] of [[1440, 900], [2000, 1243], [1000, 800], [390, 844]] as const) {
      await page.setViewportSize({ width, height });
      await expect(page.locator('#rail-tab-agents')).toHaveAttribute('aria-selected', 'true');
      expect(await innerScrollers(page), `inner scrollbars at ${width}x${height}`).toEqual([]);
      // The crew shows its first four rows and "Show all 24".
      await expect(page.locator('#board-agents .board-agent')).toHaveCount(4);
      await expect(crewAll).toHaveText('Show all 24');
      expect(await page.evaluate(() => document.documentElement.scrollHeight > document.documentElement.clientHeight), 'the page scrolls').toBe(true);
      await crewAll.click();
      await expect(page.locator('#board-agents .board-agent')).toHaveCount(24);
      expect(await innerScrollers(page), `inner scrollbars at ${width}x${height}, crew shown in full`).toEqual([]);
      await crewAll.click();
      await expect(crewAll).toHaveText('Show all 24');
      await page.locator('#rail-tab-transcripts').click();
      await expect(page.locator('#board-transcripts')).toBeVisible();
      expect(await innerScrollers(page), `inner scrollbars at ${width}x${height} on TRANSCRIPTS`).toEqual([]);
      await page.locator('#rail-tab-agents').click();
    }
  });

  // The wide case is 1000px tall: with the crew folded to four rows the rail
  // fits a 1243px window at 2000 wide, where it stays pinned under the bar
  // and has nothing to ride.
  for (const [width, height] of [[1440, 900], [2000, 1000]] as const) {
    test(`at ${width}x${height} the page's own scroll brings the Break Room's GIF and credit whole into view, and back up the CREW tabs, light and dark`, async ({ page }, testInfo) => {
      await fakeGiphy(page);
      await page.setViewportSize({ width, height });
      await pair(page);
      const card = page.locator('#board-break-room');
      await expect(card.locator('.break-room__credit')).toHaveText('Waiting Minions GIF · Fake Studio');
      // A long board, so the rail rides a page much taller than itself.
      await page.locator('.board-band--settled .board-band__more').click();
      // At 2000 wide the folded rail is the shortest (its rows wrap least):
      // open the history and disposed bands, so it is well taller than the
      // window whatever the font (about 220px with CI's, 340px here).
      if (width >= 2000) {
        for (const band of ['history', 'disposed']) {
          const toggle = page.locator(`#board-agents [data-section="${band}"]`);
          await toggle.click();
          await expect(toggle).toHaveAttribute('aria-expanded', 'true');
        }
      }
      await page.evaluate(() => window.scrollTo(0, 0));
      const measured: Record<string, unknown>[] = [];
      for (const theme of ['light', 'dark'] as const) {
        if ((await page.locator('html').getAttribute('class') ?? '').includes('dark') !== (theme === 'dark')) await page.locator('#theme-toggle').click();
        if (theme === 'dark') await expect(page.locator('html')).toHaveClass(/dark/u);
        else await expect(page.locator('html')).not.toHaveClass(/dark/u);
        const rail = await boxIn(page, '#agents-rail');
        // Down to the page's end, wheeling over the board.
        await wheelToEnd(page, Math.round(rail.left) - 200, Math.round(height / 2), 240);
        const gif = await boxIn(page, '#board-break-room .break-room__frame');
        const credit = await boxIn(page, '#board-break-room .break-room__foot');
        const railAtEnd = await boxIn(page, '#agents-rail');
        measured.push({ theme, gif, credit, railAtEnd });
        for (const [part, box] of [['GIF', gif], ['GIPHY credit', credit]] as const) {
          expect(box.top, `${part} top in the window (${theme})`).toBeGreaterThanOrEqual(0);
          expect(box.bottom, `${part} foot in the window (${theme})`).toBeLessThanOrEqual(box.vh);
        }
        // The rail's foot rests at the page's foot gap: no brain button to clear.
        expect(railAtEnd.vh - railAtEnd.bottom, `rail foot gap (${theme})`).toBeCloseTo(16, 0);
        await page.screenshot({ path: testInfo.outputPath(`rail-${width}-${theme}-page-end.png`) });
        // Back up by what the rail hangs above the command bar, and two
        // notches more: the CREW tabs are whole in view again while the page
        // is still far from its top.
        const bar = await boxIn(page, '#command-bar');
        // The rail's top rests 16px under the bar (components.css).
        const overhang = Math.ceil(bar.bottom + 16 - railAtEnd.top);
        expect(overhang, `the rail is taller than the window (${theme})`).toBeGreaterThan(0);
        await page.mouse.move(Math.round(rail.left) - 200, Math.round(height / 2));
        for (let moved = 0; moved < overhang + 240; moved += 120) {
          await page.mouse.wheel(0, -120);
          await settledScroll(page);
        }
        const tabs = await boxIn(page, '#agents-rail .agents-rail__tabs');
        const scrollY = await page.evaluate(() => window.scrollY);
        measured.push({ theme, tabs, scrollY, overhang });
        expect(scrollY, `the page is still scrolled (${theme})`).toBeGreaterThan(300);
        expect(tabs.top, `CREW tabs top in view (${theme})`).toBeGreaterThanOrEqual(0);
        expect(tabs.bottom, `CREW tabs foot in view (${theme})`).toBeLessThanOrEqual(tabs.vh);
        await page.screenshot({ path: testInfo.outputPath(`rail-${width}-${theme}-back-up.png`) });
        await page.evaluate(() => window.scrollTo(0, 0));
      }
      writeFileSync(testInfo.outputPath(`rail-${width}-boxes.json`), `${JSON.stringify(measured, null, 1)}\n`);
    });
  }

  test('at 1000px, where the brain button stays, the page\'s end shows the GIF and credit whole and clear of it', async ({ page }, testInfo) => {
    await fakeGiphy(page);
    await page.setViewportSize({ width: 1000, height: 800 });
    await pair(page);
    await expect(page.locator('#board-break-room .break-room__credit')).toHaveText('Waiting Minions GIF · Fake Studio');
    await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
    const fab = await boxIn(page, '#gru-fab');
    for (const part of ['.break-room__card', '.break-room__frame', '.break-room__foot']) {
      const box = await boxIn(page, `#board-break-room ${part}`);
      expect(box.bottom, `${part} in the window`).toBeLessThanOrEqual(box.vh);
      const overlaps = box.left < fab.right && fab.left < box.right && box.top < fab.bottom && fab.top < box.bottom;
      expect(overlaps, `${part} under the brain button: ${JSON.stringify({ box, fab })}`).toBe(false);
    }
    await page.screenshot({ path: testInfo.outputPath('rail-1000-page-end.png') });
  });

  test('the wheel over the crew list scrolls the page: no dead zone, no list of its own to scroll first', async ({ page }) => {
    await fakeGiphy(page);
    await page.setViewportSize({ width: 1440, height: 900 });
    await pair(page);
    await page.locator('.board-band--settled .board-band__more').click();
    await page.evaluate(() => window.scrollTo(0, 0));
    const row = await page.locator('#board-agents .board-agent').nth(3).boundingBox();
    expect(row).not.toBeNull();
    await page.mouse.move(row!.x + row!.width / 2, row!.y + row!.height / 2);
    await page.mouse.wheel(0, 300);
    await expect.poll(() => page.evaluate(() => Math.round(window.scrollY))).toBeGreaterThanOrEqual(290);
    // And over the repositories and the Break Room, all the way down.
    const repos = await page.locator('#board-repos').boundingBox();
    await page.mouse.move(repos!.x + repos!.width / 2, Math.min(repos!.y + 40, 860));
    const before = await page.evaluate(() => window.scrollY);
    await page.mouse.wheel(0, 300);
    await expect.poll(() => page.evaluate(() => window.scrollY)).toBeGreaterThan(before + 100);
  });

  test('"Show fewer" far down the page folds the crew and keeps the control on screen', async ({ page }) => {
    await fakeGiphy(page);
    await page.setViewportSize({ width: 1440, height: 900 });
    await pair(page);
    await page.locator('.board-band--settled .board-band__more').click();
    const crewAll = page.locator('#board-agents [data-section="crew-all"]');
    await crewAll.click();
    await expect(crewAll).toHaveText('Show fewer');
    await crewAll.scrollIntoViewIfNeeded();
    await crewAll.click();
    await expect(crewAll).toHaveText('Show all 24');
    await expect(crewAll).toBeFocused();
    await expect(crewAll).toBeInViewport({ ratio: 1 });
  });
});

test.describe('no brain button where Gru is on the left (owner, 2026-12-20)', () => {
  test('at 1440x900 there is no brain button, the page ends at the normal gap, and the collapsed chat\'s rail carries the unread count', async ({ page }, testInfo) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await pair(page);
    const fab = page.locator('#gru-fab');
    await expect(fab).toBeHidden();
    expect(await fab.evaluate((node) => getComputedStyle(node).display)).toBe('none');
    // Not reachable by keyboard either: a display-none button takes no focus.
    await fab.evaluate((node) => (node as HTMLButtonElement).focus());
    await expect(fab).not.toBeFocused();
    // The page's last card ends 16px from the window's foot, not 96px.
    await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
    const board = await boxIn(page, '#board-view');
    expect(board.vh - board.bottom).toBeCloseTo(16, 0);
    await page.screenshot({ path: testInfo.outputPath('cockpit-no-brain-button.png') });
    // Collapse the pane, then a reply streams in: the rail shows the count.
    await page.locator('#chat-input').fill('unread probe');
    await page.locator('#chat-send').click();
    await page.locator('#chat-collapse').click();
    await expect(page.locator('#chat-rail')).toBeVisible();
    const badge = page.locator('#chat-rail .console__rail-badge');
    await expect(badge).toBeVisible();
    await expect(badge).not.toHaveText('0');
    await expect(page.locator('#chat-rail')).toHaveAttribute('aria-label', /^Open Gru chat, \d+ unread$/u);
    await page.locator('#chat-rail').click();
    await expect(page.locator('#chat-rail')).toBeHidden();
    await expect(page.locator('#chat-input')).toBeFocused();
  });

  for (const [width, height] of [[1000, 800], [390, 844]] as const) {
    test(`at ${width}px the brain button stays, the only way into Gru's chat, and opens it`, async ({ page }) => {
      await page.setViewportSize({ width, height });
      await pair(page);
      const fab = page.locator('#gru-fab');
      await expect(fab).toBeVisible();
      await fab.click();
      await expect(page.locator('#chat-sheet')).toHaveAttribute('data-open', 'true');
      await expect(page.locator('#chat-input')).toBeVisible();
    });
  }
});
