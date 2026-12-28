import fs from 'node:fs';
import path from 'node:path';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { WebSocket, type RawData } from 'ws';
import { barFootprint } from './bar-footprint.js';

/** The mock's token — same env knob the mock itself reads (GRU_MOCK_TOKEN, default 'dev-token'). */
const MOCK_TOKEN = process.env.GRU_MOCK_TOKEN ?? 'dev-token';

/**
 * Smoke: pair → chat → streamed reply → reconnect keeps history,
 * mobile corner bubble, both themes snapshotted. Runs against the
 * dev-only mock (see web/mock/server.ts) via vite preview.
 */

async function pair(page: Page): Promise<void> {
  await page.goto('/');
  await expect(page.locator('#pairing-view')).toBeVisible();
  await page.locator('#pair-token').fill(MOCK_TOKEN);
  await page.locator('#pair-submit').click();
  await expect(page.locator('#chat-view')).toBeVisible();
}

/** Approved compact board (j-1064): FOR GRU starts collapsed and COLD is
 * count-only. Classification checks reveal the section first, exactly as
 * an operator would; the reveal is idempotent and never re-collapses. */
async function revealForGru(page: Page): Promise<void> {
  // The reveal must wait for the rendered board: a click before the first
  // snapshot push would find no toggle and silently skip.
  await expect(page.locator('#board-view')).toBeVisible();
  const toggle = page.locator('.board-band[data-section="for-gru"] .board-band__more');
  if ((await toggle.count()) > 0 && (await toggle.getAttribute('aria-expanded')) === 'false') {
    await toggle.click();
  }
}

async function revealCold(page: Page): Promise<void> {
  // The reveal must wait for the rendered board: a click before the first
  // snapshot push would find no toggle and silently skip.
  await expect(page.locator('#board-view')).toBeVisible();
  const toggle = page.locator('.board-band[data-section="cold"] .board-band__more');
  if ((await toggle.count()) > 0 && (await toggle.getAttribute('aria-expanded')) === 'false') {
    await toggle.click();
  }
}

/** The settled preview is bounded at three; the head keeps the FULL count. */
async function revealAllSettled(page: Page): Promise<void> {
  const more = page.locator('.board-band[data-section="settled"] .board-band__more');
  if ((await more.count()) > 0 && (await more.getAttribute('aria-expanded')) === 'false') {
    await more.click();
  }
}

/** Pair on a phone viewport: the board is the DEFAULT view (SPEC ruling 11). */
async function pairMobile(page: Page): Promise<void> {
  await page.goto('/');
  await expect(page.locator('#pairing-view')).toBeVisible();
  await page.locator('#pair-token').fill(MOCK_TOKEN);
  await page.locator('#pair-submit').click();
  await expect(page.locator('#board-view')).toBeVisible();
}

/** Private browser-evidence for the PR-number label (j-982): the actual
 * row in light/dark, desktop/phone. The capture root is gitignored; the
 * files stay in the lane worktree for the human/vision review. */
const PR_NUMBER_CAPTURE_DIR = path.join(
  import.meta.dirname,
  '..',
  '..',
  '_bmad-output',
  'board-pr-number-links',
  'captures',
);

async function capturePrNumberRow(row: Locator, name: string): Promise<void> {
  fs.mkdirSync(PR_NUMBER_CAPTURE_DIR, { recursive: true });
  await row.scrollIntoViewIfNeeded();
  await row.screenshot({ path: path.join(PR_NUMBER_CAPTURE_DIR, `${name}.png`) });
}

/** A capture run must start from an empty directory: images left by an
 * earlier head must never survive a failed run as apparent current-head
 * evidence for the human/vision review. `force` covers the normal
 * first-run absence; real removal failures still throw. */
function clearPrNumberCaptures(): void {
  fs.rmSync(PR_NUMBER_CAPTURE_DIR, { recursive: true, force: true });
}

/** The numbered label must be visible as text, inside the row meta line
 * and never clipped (j-982 acceptance D). */
async function expectPrLabelFits(row: Locator): Promise<void> {
  const link = row.locator('.board-job__pr');
  await expect(link).toBeVisible();
  const meta = row.locator('.board-job__meta');
  const [labelBox, metaBox] = await Promise.all([link.boundingBox(), meta.boundingBox()]);
  expect(labelBox, 'numbered PR link has a box').not.toBeNull();
  expect(metaBox, 'row meta line has a box').not.toBeNull();
  expect(labelBox!.x).toBeGreaterThanOrEqual(metaBox!.x - 1);
  expect(labelBox!.x + labelBox!.width).toBeLessThanOrEqual(metaBox!.x + metaBox!.width + 1);
  const clipped = await link.evaluate((node) => node.scrollWidth > node.clientWidth + 1);
  expect(clipped, 'label not clipped inside the link').toBe(false);
}

async function sendAndWaitReply(page: Page, text: string): Promise<void> {
  await page.locator('#chat-input').fill(text);
  await page.locator('#chat-send').click();
  // Own bubble lands acked, the Gru reply streams to a settled turn.
  await expect(page.locator('.msg--user', { hasText: text })).toBeVisible();
  const reply = page.locator('.msg--gru', { hasText: `You said: "${text}"` });
  await expect(reply).toBeVisible();
  await expect(reply).not.toHaveClass(/msg--streaming/);
}

test('pair, send, streamed reply with tool line', async ({ page }) => {
  await pair(page);
  await sendAndWaitReply(page, 'build me a rocket');
  // Clean-chat clause: the tool line sits in a collapsed service band —
  // one tap reveals the machinery.
  const toolBand = page.locator('.service-band', {
    has: page.locator('.tool-line', { hasText: 'mock-echo' }),
  });
  await expect(toolBand).toHaveCount(1);
  await toolBand.locator('.service-band__head').click();
  await expect(page.locator('.tool-line', { hasText: 'mock-echo' })).toBeVisible();
});

test('chat times (owner pick 2026-12-03): each message shows its time; the newest reply says how long ago', async ({ page }) => {
  await pair(page);
  await sendAndWaitReply(page, 'what time is it');
  // Each bubble's time sits right under it, on its own side.
  const userTime = page.locator('.msg--user', { hasText: 'what time is it' }).locator('xpath=following-sibling::*[1]');
  await expect(userTime).toHaveClass(/msg-stamp--user/u);
  await expect(userTime.locator('time')).toHaveText(/\d{1,2}:\d{2}/u);
  const replyTime = page.locator('.msg--gru', { hasText: 'You said: "what time is it"' }).locator('xpath=following-sibling::*[1]');
  await expect(replyTime).toHaveClass(/msg-stamp--gru/u);
  await expect(replyTime).toContainText('just now');
  // The conversation opens on today's divider.
  await expect(page.locator('#chat-log .chat-divider--day').first()).toHaveText('Today');
  // A tap shows the full stamp, to the second; the "ago" steps aside.
  await replyTime.click();
  await expect(replyTime).toHaveClass(/msg-stamp--open/u);
  await expect(replyTime.locator('time')).toHaveText(/\d{1,2}:\d{2}:\d{2}/u);
  await expect(replyTime.locator('.msg-stamp__ago')).toBeHidden();
  // Service events carry their time once the band is open.
  const band = page.locator('.service-band', { has: page.locator('.tool-line', { hasText: 'mock-echo' }) }).last();
  await band.locator('.service-band__head').click();
  const toolLine = band.locator('.tool-line', { hasText: 'mock-echo' });
  await expect(toolLine).toHaveAttribute('data-time', /\d{1,2}:\d{2}/u);
  // ...and the time actually renders at the end of the line.
  expect(await toolLine.evaluate((node) => getComputedStyle(node, '::after').content)).toMatch(/\d{1,2}:\d{2}/u);
});

test('multi-line composer (desktop, fine pointer): Shift+Enter newlines, grows without horizontal overflow, Enter sends intact', async ({ page }) => {
  await pair(page);
  const input = page.locator('#chat-input');
  const restHeight = (await input.boundingBox())!.height;

  const line1 = 'steal the moon';
  const line2 = 'minions assemble at dawn';
  await input.click();
  await page.keyboard.type(line1);
  await page.keyboard.press('Shift+Enter');
  await page.keyboard.type(line2);
  await expect(input).toHaveValue(`${line1}\n${line2}`);

  // The composer visibly grew, the composer itself fits the viewport,
  // and the chat panel still fits one column (document-level scrollWidth
  // is polluted by a PRE-EXISTING nav overflow at narrow widths — the
  // composer surface is what this lane owns).
  const grownHeight = (await input.boundingBox())!.height;
  expect(grownHeight).toBeGreaterThan(restHeight);
  expect((await input.boundingBox())!.x).toBeGreaterThanOrEqual(0);
  const panelFits = await page.evaluate(() => {
    const panel = document.getElementById('chat-view')!;
    return panel.scrollWidth <= panel.clientWidth;
  });
  expect(panelFits).toBe(true);

  // Enter (no Shift) sends; the newline arrives in the log INTACT.
  await page.keyboard.press('Enter');
  const bubbleText = await page.locator('.msg--user .msg__text').last().textContent();
  expect(bubbleText).toBe(`${line1}\n${line2}`);
  const reply = page.locator('.msg--gru', { hasText: `You said: "${line1}` });
  await expect(reply).toBeVisible();
  await expect(reply).not.toHaveClass(/msg--streaming/);

  // The composer collapsed back to its rest height after the send.
  await expect
    .poll(async () => (await input.boundingBox())!.height)
    .toBeLessThanOrEqual(restHeight + 1);
  await expect(input).toHaveValue('');
});

test('held Enter auto-repeat never refills the cleared composer (#26, real browser)', async ({ page }) => {
  await pair(page);
  const input = page.locator('#chat-input');
  await input.fill('hold it boss');

  // A physical hold: one keydown sends, then the browser's auto-repeats
  // arrive before the keyup. Playwright marks every down after the first
  // on a held key as a repeat, so Chromium's default would insert newlines
  // if the handler let the repeats keep their native action.
  await page.keyboard.down('Enter');
  await page.keyboard.down('Enter');
  await page.keyboard.down('Enter');
  await page.keyboard.up('Enter');

  // The first press sent exactly one message; the repeats typed nothing
  // into the composer the send cleared.
  await expect(input).toHaveValue('');
  await expect(page.locator('.msg--user', { hasText: 'hold it boss' })).toHaveCount(1);
  const reply = page.locator('.msg--gru', { hasText: `You said: "hold it boss"` });
  await expect(reply).toBeVisible();
  await expect(reply).not.toHaveClass(/msg--streaming/);
});

test('composer caps at ~10rem and scrolls internally past the cap', async ({ page }) => {
  await pair(page);
  const input = page.locator('#chat-input');
  const lines = Array.from({ length: 14 }, (_, i) => `line ${i + 1} of the tall draft`);
  await input.fill(lines.join('\n'));
  const geo = await input.evaluate((el) => ({
    height: (el as HTMLElement).getBoundingClientRect().height,
    scrollH: (el as HTMLTextAreaElement).scrollHeight,
    clientH: (el as HTMLElement).clientHeight,
  }));
  expect(geo.height).toBeLessThanOrEqual(161); // max-height: 10rem + rounding
  expect(geo.scrollH).toBeGreaterThan(geo.clientH); // internal scroll engaged
  await page.locator('#chat-send').click();
  await expect(page.locator('.msg--user', { hasText: 'line 14 of the tall draft' })).toBeVisible();
  // Send collapsed the capped composer back to one row.
  await expect(input).toHaveValue('');
  await expect.poll(async () => (await input.boundingBox())!.height).toBeLessThanOrEqual(70);
});

test('touch composer on a 390px phone (coarse pointer): return inserts a newline, send button visible, click-to-send works', async ({ browser }) => {
  // Emulate the TOUCH INPUT MODALITY, not just the width: the composer
  // keys off `(pointer: coarse)`, which phones match and a narrow DESKTOP
  // window does not. hasTouch is what flips Chromium's pointer media.
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 },
    hasTouch: true,
  });
  const page = await context.newPage();
  await pairMobile(page);
  await page.locator('#gru-fab').click();
  await expect(page.locator('#chat-sheet')).toHaveAttribute('data-open', 'true');
  const input = page.locator('#chat-input');
  const restHeight = (await input.boundingBox())!.height;
  expect(
    await page.evaluate(() => window.matchMedia('(pointer: coarse)').matches),
  ).toBe(true); // the emulation premise itself, asserted

  // The return key is labeled for its actual job, and the SEND BUTTON is
  // visible — on touch it is the send gesture.
  await expect(input).toHaveAttribute('enterkeyhint', 'enter');
  await expect(page.locator('#chat-send')).toBeVisible();

  await input.click();
  await page.keyboard.type('line one of the plan');
  // RETURN KEY MUST NOT SEND on touch — it inserts a newline.
  await page.keyboard.press('Enter');
  await page.keyboard.type('line two of the plan');
  await expect(input).toHaveValue('line one of the plan\nline two of the plan');
  // Nothing of MINE was sent (the shared mock log replays earlier tests'
  // user bubbles, so the no-send check is text-scoped, not count-based).
  await expect(page.locator('.msg--user', { hasText: 'line one of the plan' })).toHaveCount(0);
  expect((await input.boundingBox())!.height).toBeGreaterThan(restHeight);
  expect((await input.boundingBox())!.x).toBeGreaterThanOrEqual(0);
  // The composer surface never overflows horizontally inside the sheet
  // (document-level scrollWidth is polluted by a PRE-EXISTING nav
  // overflow at narrow widths — the composer surface is what this lane
  // owns).
  const sheetFits = await page.evaluate(() => {
    const sheet = document.getElementById('chat-sheet')!;
    return sheet.scrollWidth <= sheet.clientWidth;
  });
  expect(sheetFits).toBe(true);
  // Controls stay reachable: attach + send sit inside the viewport, on
  // BOTH axes (a grown composer must not push them off the phone screen).
  for (const control of ['#chat-attach', '#chat-send']) {
    const box = (await page.locator(control).boundingBox())!;
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(390);
    expect(box.y).toBeGreaterThanOrEqual(0);
    expect(box.y + box.height).toBeLessThanOrEqual(844);
  }

  // Click-to-send works; the newline arrives INTACT and the composer
  // cleared + collapsed.
  await page.locator('#chat-send').click();
  await expect(page.locator('.msg--user', { hasText: 'line two of the plan' })).toBeVisible();
  const bubbleText = await page.locator('.msg--user .msg__text').last().textContent();
  expect(bubbleText).toBe('line one of the plan\nline two of the plan');
  await expect(input).toHaveValue('');
  await expect
    .poll(async () => (await input.boundingBox())!.height)
    .toBeLessThanOrEqual(restHeight + 1);
  await context.close();
});

test('context controls compact in place and New chat advances a reload-safe empty view', async ({ page }) => {
  await pair(page);
  await sendAndWaitReply(page, 'context control old words');
  await expect(page.locator('#chat-context-status')).toHaveText('Context unavailable');

  await expect(page.locator('#chat-compact')).toBeEnabled();
  await page.locator('#chat-compact').click();
  await expect(page.locator('#chat-context-status')).toHaveText('Compacting context…');
  await expect(page.locator('.msg--user', { hasText: 'context control old words' })).toHaveCount(1);
  // Ephemeral UI note (not a frame): stays directly visible, never banded.
  await expect(page.locator('.notice-line', { hasText: 'context compacted' })).toBeVisible();

  const compactFailure = await page.request.post('http://localhost:8788/__compact-fail', {
    headers: { Authorization: `Bearer ${MOCK_TOKEN}` },
  });
  expect(compactFailure.ok()).toBe(true);
  await expect(page.locator('#chat-compact')).toBeEnabled();
  await page.locator('#chat-compact').click();
  await expect(page.locator('#chat-context-status')).toHaveText('Compacting context…');
  // Failed controls are durable service machinery (r2 53): the notice
  // bands — expand the band head to reveal it, never an ephemeral note.
  const compactFailBand = page.locator('.service-band', {
    has: page.locator('.notice-line', { hasText: 'compact context failed: mock native compact failed' }),
  });
  await expect(compactFailBand.locator('.service-band__head')).toBeVisible();
  await compactFailBand.locator('.service-band__head').click();
  await expect(
    page.locator('.notice-line', { hasText: 'compact context failed: mock native compact failed' }),
  ).toBeVisible();
  await expect(page.locator('.msg--user', { hasText: 'context control old words' })).toHaveCount(1);

  // New chat asks through the themed Gru modal (center screen), never
  // the browser's native confirm.
  await page.locator('#chat-new').click();
  await expect(page.locator('.gru-modal__cancel')).toBeVisible();
  await page.locator('.gru-modal__cancel').click();
  await expect(page.locator('.msg--user', { hasText: 'context control old words' })).toHaveCount(1);

  await page.locator('#chat-new').click();
  await page.locator('.gru-modal__confirm').click();
  await expect(page.locator('.msg--user', { hasText: 'context control old words' })).toHaveCount(0);
  await page.reload();
  await expect(page.locator('.msg--user', { hasText: 'context control old words' })).toHaveCount(0);
  await sendAndWaitReply(page, 'first words in fresh epoch');
});

test('failed New chat restores history and delivers a word typed in the pending view once', async ({ page }) => {
  await pair(page);
  await sendAndWaitReply(page, 'retired words before failed reset');
  const armFailure = await page.request.post('http://localhost:8788/__new-chat-fail', {
    headers: { authorization: `Bearer ${MOCK_TOKEN}` },
  });
  expect(armFailure.ok()).toBe(true);

  await page.locator('#chat-new').click();
  await page.locator('.gru-modal__confirm').click();
  await expect(page.locator('#chat-context-status')).toHaveText('Starting new chat…');
  await expect(page.locator('.msg--user', { hasText: 'retired words before failed reset' })).toHaveCount(0);
  await page.locator('#chat-input').fill('word typed during failed reset');
  await page.locator('#chat-send').click();
  await expect(page.locator('.msg--user', { hasText: 'word typed during failed reset' })).toHaveCount(1);
  await page.reload();
  await expect(page.locator('#chat-view')).toBeVisible();
  await expect(page.locator('.msg--user', { hasText: 'word typed during failed reset' })).toHaveCount(1);

  // The failed reset surfaces on reconnect; reveal the service notice and
  // assert that the restored history is present exactly once.
  await page
    .locator('.service-band', {
      has: page.locator('.notice-line', { hasText: 'New chat did not complete before reconnect' }),
    })
    .locator('.service-band__head')
    .click();
  await expect(
    page.locator('.notice-line', { hasText: 'New chat did not complete before reconnect' }),
  ).toBeVisible();
  await expect(page.locator('.msg--user', { hasText: 'retired words before failed reset' })).toHaveCount(1);
  await expect(page.locator('.msg--user', { hasText: 'word typed during failed reset' })).toHaveCount(1);
  const reply = page.locator('.msg--gru', { hasText: 'You said: "word typed during failed reset"' });
  await expect(reply).toHaveCount(1);
  await expect(reply).not.toHaveClass(/msg--streaming/);
});

test('reconnect keeps history after reload (no duplicates)', async ({ page }) => {
  await pair(page);
  await sendAndWaitReply(page, 'remember this message');
  await page.reload();
  // Token persisted → straight into chat; history replays from the log.
  await expect(page.locator('#chat-view')).toBeVisible();
  await expect(page.locator('.msg--user', { hasText: 'remember this message' })).toHaveCount(1);
  await expect(
    page.locator('.msg--gru', { hasText: 'You said: "remember this message"' }),
  ).toHaveCount(1);
});

test('mobile viewport: board-first; chat is a corner bubble that opens a sheet', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await pairMobile(page);
  await expect(page.locator('#gru-fab')).toBeVisible();
  await expect(page.locator('#board-view')).toBeVisible();

  // Open the sheet, send, close it before the reply streams in.
  await page.locator('#gru-fab').click();
  await expect(page.locator('#chat-sheet')).toHaveAttribute('data-open', 'true');
  await page.locator('#chat-input').fill('mobile hello');
  await page.locator('#chat-send').click();
  await page.locator('#chat-sheet-grip').click();
  await expect(page.locator('#chat-sheet')).toHaveAttribute('data-open', 'false');

  // Deltas arriving while the sheet is closed raise the unread badge.
  await expect(page.locator('#chat-badge')).not.toHaveText('0');

  // Reopen: badge clears, the streamed reply is fully there.
  await page.locator('#gru-fab').click();
  await expect(page.locator('#chat-badge')).toHaveText('0');
  const reply = page.locator('.msg--gru', { hasText: 'mobile hello' });
  await expect(reply).toBeVisible();
  await expect(reply).not.toHaveClass(/msg--streaming/);
});





test('wrong token: inline error, stays on pairing across reload', async ({ page }) => {
  await page.goto('/');
  await expect(page.locator('#pairing-view')).toBeVisible();
  await page.locator('#pair-token').fill('definitely-wrong');
  await page.locator('#pair-submit').click();
  await expect(page.locator('#pair-error')).toBeVisible();
  await expect(page.locator('#pair-error')).toContainText('unauthorized');
  await expect(page.locator('#pairing-view')).toBeVisible();
  // The bad token must not stick: a reload returns to pairing, not a dead chat.
  await page.reload();
  await expect(page.locator('#pairing-view')).toBeVisible();
  await expect(page.locator('#chat-view')).toBeHidden();
});

test('legacy outbox migration is atomic and browser tabs keep independent queues', async ({
  page,
  context,
}) => {
  await page.addInitScript(() => {
    localStorage.setItem('gru-pairing-token', 'migration-test-invalid-token');
    localStorage.setItem(
      'gru-outbox',
      JSON.stringify([
        { client_msg_id: 'legacy-only', text: 'legacy queued word', status: 'queued' },
        { client_msg_id: 'duplicate', text: 'legacy duplicate', status: 'queued' },
      ]),
    );
    sessionStorage.setItem(
      'gru-outbox',
      JSON.stringify([
        { client_msg_id: 'tab-a-only', text: 'tab A queued word', status: 'queued' },
        { client_msg_id: 'duplicate', text: 'tab A wins duplicate', status: 'queued' },
      ]),
    );
  });
  await page.goto('/');
  await expect(page.locator('#pair-error')).toContainText('unauthorized');
  const migrated = await page.evaluate(() => ({
    legacy: localStorage.getItem('gru-outbox'),
    outbox: JSON.parse(sessionStorage.getItem('gru-outbox') ?? '[]') as Array<{
      client_msg_id: string;
      text: string;
    }>,
  }));
  expect(migrated.legacy).toBeNull();
  expect(migrated.outbox.map((entry) => entry.client_msg_id)).toEqual([
    'tab-a-only',
    'duplicate',
    'legacy-only',
  ]);
  expect(migrated.outbox.find((entry) => entry.client_msg_id === 'duplicate')?.text).toBe(
    'tab A wins duplicate',
  );
  await expect(page.locator('.msg--user', { hasText: 'tab A queued word' })).toHaveCount(1);

  const tabB = await context.newPage();
  await tabB.addInitScript(() => {
    localStorage.setItem('gru-pairing-token', 'migration-test-invalid-token');
    sessionStorage.setItem(
      'gru-outbox',
      JSON.stringify([
        { client_msg_id: 'tab-b-only', text: 'tab B queued word', status: 'queued' },
      ]),
    );
  });
  await tabB.goto('/');
  await expect(tabB.locator('#pair-error')).toContainText('unauthorized');
  await expect(tabB.locator('.msg--user', { hasText: 'tab B queued word' })).toHaveCount(1);
  await expect(tabB.locator('.msg--user', { hasText: 'tab A queued word' })).toHaveCount(0);
  await expect(page.locator('.msg--user', { hasText: 'tab B queued word' })).toHaveCount(0);
  await tabB.close();
});

test('mock controls reject missing/wrong tokens without state changes and valid controls act', async ({ page }) => {
  const initialReset = await page.request.post('http://localhost:8788/__reset', {
    headers: { authorization: `Bearer ${MOCK_TOKEN}` },
  });
  expect(initialReset.ok()).toBe(true);
  await pair(page);
  await sendAndWaitReply(page, 'control-state-survives');

  for (const route of ['__pulse', '__drop', '__reset', '__stress', '__compact-fail', '__new-chat-fail', '__board-mode']) {
    const missing = await page.request.post(`http://localhost:8788/${route}`);
    expect(missing.status(), `${route} missing token`).toBe(401);
    const wrong = await page.request.post(`http://localhost:8788/${route}`, {
      headers: { authorization: 'Bearer definitely-wrong' },
    });
    expect(wrong.status(), `${route} wrong token`).toBe(401);
  }

  // The board-mode control validates its body: only the known modes
  // pass, and a valid mode returns 200 without touching frame state.
  for (const body of [{}, { mode: 'nope' }, { mode: 7 }]) {
    const bad = await page.request.post('http://localhost:8788/__board-mode', {
      headers: { authorization: `Bearer ${MOCK_TOKEN}` },
      data: body,
    });
    expect(bad.status(), `__board-mode invalid body ${JSON.stringify(body)}`).toBe(400);
  }
  const modeOk = await page.request.post('http://localhost:8788/__board-mode', {
    headers: { authorization: `Bearer ${MOCK_TOKEN}` },
    data: { mode: 'default' },
  });
  expect(modeOk.ok()).toBe(true);

  // A denied drop did not touch the live socket, and a denied reset did not
  // clear durable mock history.
  await expect(page.locator('#banners .banner')).toBeHidden();
  await sendAndWaitReply(page, 'still-connected-after-denials');
  await page.reload();
  await expect(page.locator('.msg--user', { hasText: 'control-state-survives' })).toHaveCount(1);
  await expect(page.locator('.msg--user', { hasText: 'still-connected-after-denials' })).toHaveCount(1);
  await page.locator('#chat-compact').click();
  await expect(page.locator('#chat-context-announcement')).toHaveText(
    'Context compacted successfully',
  );

  const board = new WebSocket('ws://localhost:8788/board/ws');
  const nextBoardSnapshot = (): Promise<void> => new Promise((resolve, reject) => {
    const onMessage = (data: RawData): void => {
      const frame = JSON.parse(String(data)) as { type?: string };
      if (frame.type !== 'board') return;
      board.off('message', onMessage);
      resolve();
    };
    board.on('message', onMessage);
    board.once('error', reject);
  });
  const initialSnapshot = nextBoardSnapshot();
  await new Promise<void>((resolve, reject) => {
    board.once('open', () => {
      board.send(JSON.stringify({ type: 'auth', token: MOCK_TOKEN }));
      resolve();
    });
    board.once('error', reject);
  });
  await initialSnapshot;
  const pushed = nextBoardSnapshot();
  const pulse = await page.request.post('http://localhost:8788/__pulse', {
    headers: { authorization: `Bearer ${MOCK_TOKEN}` },
  });
  expect(pulse.ok()).toBe(true);
  await pushed;
  board.close();

  const reset = await page.request.post('http://localhost:8788/__reset', {
    headers: { authorization: `Bearer ${MOCK_TOKEN}` },
  });
  expect(reset.ok()).toBe(true);
  await page.reload();
  await expect(page.locator('#chat-view')).toBeVisible();
  await expect(page.locator('.msg--user', { hasText: 'control-state-survives' })).toHaveCount(0);

  const drop = await page.request.post('http://localhost:8788/__drop', {
    headers: { authorization: `Bearer ${MOCK_TOKEN}` },
  });
  expect(drop.ok()).toBe(true);
  await expect(page.locator('#banners .banner')).toBeVisible();
  await expect(page.locator('#banners .banner')).toBeHidden({ timeout: 15_000 });
});

test('socket drop shows a degraded banner that clears on recovery', async ({ page }) => {
  await pair(page);
  const dropped = await page.request.post('http://localhost:8788/__drop', {
    headers: { authorization: `Bearer ${MOCK_TOKEN}` },
  });
  expect(dropped.ok()).toBe(true);
  await expect(page.locator('#banners .banner')).toBeVisible();
  // The client reconnects by itself; the banner clears when the socket opens.
  await expect(page.locator('#banners .banner')).toBeHidden({ timeout: 15_000 });
  // And chat still works after recovery.
  await sendAndWaitReply(page, 'post-drop message');
});

test.describe('board (E6, mock feed)', () => {
  test('FOR YOU owner band renders the pending owner obligations above the job bands', async ({ page }) => {
    await pair(page);
    await expect(page.locator('#board-view')).toBeVisible();
    const band = page.locator('#board-owner');
    await expect(band).toBeVisible();
    await expect(band.locator('.board-band__label')).toHaveText('FOR YOU');
    // The combined fixtures owe two owner actions: one typed decision plus
    // one evidence-bound ready PR. Machine stops never ring the owner band.
    await expect(band.locator('.board-band__count')).toHaveText('2 pending');
    const decision = band.locator('.board-owner__row', { hasText: 'Merge the payment retry fix?' });
    await expect(decision).toBeVisible();
    await expect(decision.locator('.board-notification__question')).toHaveText('Merge the payment retry fix pull request?');
    await expect(decision.locator('.board-notification__recommendation')).toContainText('Gru recommends');
    await expect(decision.locator('.board-notification__option-button')).toHaveCount(2);
    await expect(decision.locator('.board-notification__option-consequence').first()).toContainText('You merge it on the provider page');
    // #691: the merge question card carries the same OPEN PR action the ready
    // row uses, as an external link — never an in-app merge button.
    const openPr = decision.locator('a.board-notification__open');
    await expect(openPr).toHaveText('OPEN PR ↗');
    await expect(openPr).toHaveAttribute('href', 'https://example.invalid/pr/41');
    await expect(openPr).toHaveAttribute('target', '_blank');
    await expect(openPr).toHaveAttribute('rel', 'noopener noreferrer');
    await expect(openPr).toHaveAttribute('aria-label', 'OPEN PR ↗ — Open the payment retry pull request');
    // No generic Ack and no routine re-arm control on the owner surface.
    await expect(decision.locator('.board-owner__ack')).toHaveCount(0);
    await expect(decision.locator('.board-notification__ack')).toHaveCount(0);
    await expect(band).not.toContainText('ack this notification');
    // Machine attention stays out of the owner band (NEEDS GRU owns it).
    await expect(band).not.toContainText('quota wall');
    // The ready PR row: exact-head reason + OPEN PR as an external link,
    // with MERGE beside it.
    const pr = band.locator('.board-owner__row--pr', { hasText: 'Fix the payment retry loop' });
    await expect(pr).toBeVisible();
    await expect(pr).toContainText('ready for you');
    await expect(pr).toContainText('CI green');
    const open = pr.locator('.board-owner__open');
    await expect(open).toHaveText('OPEN PR ↗');
    await expect(open).toHaveAttribute('href', 'https://example.invalid/pr/41');
    await expect(open).toHaveAttribute('target', '_blank');
    // The first press only asks, a double click or a held key included;
    // Cancel takes it back.
    const asked: string[] = [];
    page.on('request', (request) => { if (request.url().includes('/api/merge/owner')) asked.push(request.url()); });
    const merge = pr.locator('.board-owner__merge-button');
    await expect(merge).toHaveText('MERGE');
    const before = await merge.boundingBox();
    await merge.dblclick();
    await expect(merge).toHaveText('YES, MERGE');
    expect((await merge.boundingBox())?.width).toBe(before?.width);
    await pr.locator('.board-owner__merge-cancel').click();
    await merge.focus();
    await page.keyboard.down('Enter');
    await page.keyboard.down('Enter');
    await page.keyboard.up('Enter');
    await expect(merge).toHaveText('YES, MERGE');
    await pr.locator('.board-owner__merge-cancel').click();
    await expect(merge).toHaveText('MERGE');
    await expect(merge).toBeFocused();
    expect(asked).toEqual([]);
    // Machine attention stays OUT of the owner band (NEEDS GRU owns it).
    await expect(band).not.toContainText('Review round demo-api-payment-fix-r1 is INCOMPLETE');
    await expect(band).not.toContainText('Agent mock-minion-quota stopped');
  });

  test('dense rows collapse by default; expanding reveals the round lens chips', async ({ page }) => {
    await pair(page);
    await expect(page.locator('#board-view')).toBeVisible();
    // v6.1 ruling 1: the Chat/Board segmented toggle is GONE — chat is
    // always docked on desktop, the FAB owns mobile. Absence is pinned,
    // not implied (a restored toggle must fail here).
    await expect(page.locator('#tab-chat')).toHaveCount(0);
    await expect(page.locator('#tab-board')).toHaveCount(0);
    await expect(page.locator('.command-bar__tabs')).toHaveCount(0);
    // FOR YOU (owner approval 2026-09-28) leads the board — the permanent
    // owner-action band — then the v4 job bands; rows group under sticky
    // band separators.
    await expect(page.locator('.board-band__label').first()).toHaveText('FOR YOU');
    await revealForGru(page);
    await expect(
      page.locator('.board-band--needs-you .board-job', { hasText: 'Merge main into the retry branch' }),
    ).toBeVisible();

    // Collapsed default: summary face only — no detail nodes in the DOM.
    const job = page.locator('.board-job', { hasText: 'Fix the payment retry loop' });
    await expect(job).toHaveAttribute('data-expanded', 'false');
    await expect(job.locator('.board-job__body')).toHaveCount(0);
    await expect(page.locator('.board-lens')).toHaveCount(0);
    // Line 1 carries the status dot + chip; line 2 the repo/branch/ages.
    await expect(job.locator('.board-job__dot')).toBeVisible();
    await expect(job.locator('.board-job__branch')).toContainText('gru/demo-api-payment-fix');
    // The one compact signal carries this job's live round; the mock's
    // unbound machine notification stays in the global NEEDS GRU tracker.
    const signal = job.locator('.board-job__signal');
    await expect(signal).toContainText('live');
    await expect(signal).toContainText('1 blocker');
    // The global NEEDS GRU number lives on the attention card's Gru line.
    await expect(page.locator('.board-owner__gru')).toHaveText(/^Gru is handling \d+ live alerts?$/u);

    // Expand the row, then the round row: all 9 lens chips appear.
    await job.locator('.board-job__toggle').click();
    await expect(job).toHaveAttribute('data-expanded', 'true');
    await expect(job.locator('.board-lane')).toBeVisible();
    const round = job.locator('.board-round__toggle');
    await expect(round).toContainText('3/9 lenses');
    await expect(round).toContainText('1 blocker');
    await round.click();
    await expect(page.locator('.board-lens')).toHaveCount(9);
    // The standing crew is on the rail.
    await expect(page.locator('#board-agents .board-agent', { hasText: 'silas' })).toBeVisible();
    // The notification center opens with the sample feed.
    await page.locator('#notification-bell').click();
    await expect(page.locator('.board-notification').first()).toBeVisible();
    await page.locator('#notification-bell').click();
  });

  test('PR numbers: each heist link shows its canonical request number', async ({
    page,
  }) => {
    await pair(page);
    await revealForGru(page);
    await expect(page.locator('#board-view')).toBeVisible();
    // GitHub /pull/ route: the number rides the visible label; href,
    // new-tab target and noreferrer semantics are untouched.
    const gh = page.locator('.board-job', { hasText: 'Merge main into the retry branch' });
    await expect(gh.locator('.board-job__pr')).toHaveText('PR #43 ↗');
    await expect(gh.locator('.board-job__pr')).toHaveAttribute(
      'href',
      'https://github.com/acme/demo-api/pull/43',
    );
    await expect(gh.locator('.board-job__pr')).toHaveAttribute('target', '_blank');
    await expect(gh.locator('.board-job__pr')).toHaveAttribute('rel', 'noreferrer');
    // GitLab /-/merge_requests/ route: same contract, its own number —
    // no shared/stale constant across heists.
    const gl = page.locator('.board-job', { hasText: 'Landing copy refresh' });
    await expect(gl.locator('.board-job__pr')).toHaveText('PR #42 ↗');
    await expect(gl.locator('.board-job__pr')).toHaveAttribute(
      'href',
      'https://gitlab.demo.invalid/sample/sample-site/-/merge_requests/42',
    );
  });

  test('a numbered PR link keeps external navigation and never toggles the heist disclosure', async ({
    page,
  }) => {
    // Fixture links must never hit the network from a test run.
    await page.context().route('https://github.com/**', (route) => route.abort());
    await pair(page);
    await revealForGru(page);
    await expect(page.locator('#board-view')).toBeVisible();
    const row = page.locator('.board-job', { hasText: 'Merge main into the retry branch' });
    const link = row.locator('.board-job__pr');
    await expect(row).toHaveAttribute('data-expanded', 'false');
    await expect(link).toHaveText('PR #43 ↗');
    // Keyboard activation opens the external destination in a new tab and
    // leaves the disclosure closed (the click must not bubble to the row).
    await link.focus();
    const popupPromise = page.waitForEvent('popup');
    await page.keyboard.press('Enter');
    const popup = await popupPromise;
    await popup.close();
    await expect(row).toHaveAttribute('data-expanded', 'false');
    // Pointer activation behaves the same.
    const pointerPopupPromise = page.waitForEvent('popup');
    await link.click();
    const pointerPopup = await pointerPopupPromise;
    await pointerPopup.close();
    await expect(row).toHaveAttribute('data-expanded', 'false');
    // The heist name/status face is untouched by the label change.
    await expect(row.locator('.board-job__name')).toHaveText('Merge main into the retry branch');
    await expect(row.locator('.board-job__status')).toHaveText('in-review');
  });

  test('PR number label: row captures in light/dark, desktop/phone (private evidence)', async ({ page }) => {
    // Stale-evidence guard: clear before anything can fail mid-run.
    clearPrNumberCaptures();
    await pair(page);
    await revealForGru(page);
    await expect(page.locator('#board-view')).toBeVisible();
    const row = page.locator('.board-job', { hasText: 'Merge main into the retry branch' });
    await expect(row.locator('.board-job__pr')).toHaveText('PR #43 ↗');
    // Desktop, light first.
    await page.setViewportSize({ width: 1280, height: 720 });
    await expect(page.locator('html')).not.toHaveClass(/dark/);
    await expectPrLabelFits(row);
    await capturePrNumberRow(row, 'pr-number-desktop-light');
    await page.locator('#theme-toggle').click();
    await expect(page.locator('html')).toHaveClass(/dark/);
    await expectPrLabelFits(row);
    await capturePrNumberRow(row, 'pr-number-desktop-dark');
    // Back to light before the phone pair so each capture sits in one theme.
    await page.locator('#theme-toggle').click();
    await expect(page.locator('html')).not.toHaveClass(/dark/);
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(page.locator('#board-view')).toBeVisible();
    await expect(row.locator('.board-job__pr')).toHaveText('PR #43 ↗');
    await expectPrLabelFits(row);
    await capturePrNumberRow(row, 'pr-number-phone-light');
    await page.locator('#theme-toggle').click();
    await expect(page.locator('html')).toHaveClass(/dark/);
    await expectPrLabelFits(row);
    await capturePrNumberRow(row, 'pr-number-phone-dark');
  });

  test('cockpit: the health pill carries the system checks, the KPI cards the folded counts, bands stay ordered', async ({ page }) => {
    await pair(page);
    await expect(page.locator('#board-view')).toBeVisible();

    // The health pill replaces the strip's status row; the KPI cards its
    // count groups (Heists / Megaminions / Crew / PRs / Reviews / Raids).
    await expect(page.locator('#command-health')).toBeVisible();
    await expect(page.locator('#board-kpis .cockpit-card')).toHaveCount(6);
    await expect(page.locator('#board-kpis .cockpit-card__label')).toHaveText(['HEISTS', 'MEGAMINIONS', 'CREW', 'PRS', 'REVIEWS', 'VECTOR RAIDS']);
    // The KPI numbers keep their v4 data-kpi keys.
    for (const kpi of [
      'jobs.total',
      'jobs.working',
      'jobs.inReview',
      'jobs.merged',
      'jobs.done',
      'jobs.parked',
      'prs.open',
      'prs.conflicting',
      'prs.mergedToday',
      'lanes.liveMinions',
      'lanes.midTurn',
      'lanes.disposed',
      'megaminions.live',
      'reviews.active',
      'vector.running',
    ]) {
      await expect(page.locator(`#board-kpis [data-kpi="${kpi}"]`)).toHaveCount(1);
    }

    // Deploy drift is mandatory and reads the mock's 3-behind build, first
    // in the pill because it needs a look.
    const deploy = page.locator('.command-health__part[data-check="deploy"]');
    await expect(deploy).toContainText('3 behind');
    await expect(deploy.locator('.command-health__flag')).toHaveText('RESTART PENDING');
    await expect(page.locator('#command-health')).toHaveAttribute('data-state', 'attention');
    await expect(page.locator('#command-health')).toHaveAttribute('aria-label', 'System health');
    await expect(page.locator('.command-health__part').first()).toHaveAttribute('data-check', 'deploy');
    await expect(page.locator('.command-health__part[data-check="verify"]')).toContainText('lock free');
    // An unwired check stays out of the text and in the title (honest n/a).
    await expect(page.locator('.command-health__part[data-check="cure"]')).toHaveCount(0);
    await expect(page.locator('#command-health')).toHaveAttribute('title', /cure: n\/a/u);

    // Bands in priority order, headers sticky separators with counts: the
    // permanent FOR YOU owner band first (owner approval 2026-09-28), then
    // the unchanged v4 job-band order. The mock hosts no pipeline queue, so
    // PIPELINE folds into the Empty row (unknown, never a zero).
    await expect(page.locator('.board-band__label')).toHaveText([
      'FOR YOU',
      'IN FLIGHT',
      'FOR GRU',
      'SETTLED',
      'COLD',
    ]);
    await expect(page.locator('#board-section-pipeline.board-folded__pill .board-folded__count')).toHaveText('—');
    // Unknown reads dashed, so it never passes for a verified empty pill.
    await expect(page.locator('#board-section-pipeline')).toHaveCSS('border-top-style', 'dashed');
    const bandSticky = await page
      .locator('.board-band--in-flight .board-band__head')
      .evaluate((node) => getComputedStyle(node).position);
    expect(bandSticky).toBe('sticky');
    await expect(page.locator('.board-band--settled .board-band__count')).toHaveText('13 heists');
    // The stalled working lane sank to COLD carrying the stale flag
    // (COLD is count-only until revealed — j-1064).
    await revealCold(page);
    const stalled = page.locator('.board-band--cold .board-job', { hasText: 'Backfill the audit log' });
    await expect(stalled).toBeVisible();
    await expect(stalled.locator('.board-job__stale')).toHaveText('stalled');
  });

  test('section truth: a merged leftover leaves NEEDS GRU; a quota-walled lane waits with its reason', async ({ page }, testInfo) => {
    await page.setViewportSize({ width: 1440, height: 1200 });
    await pair(page);
    await expect(page.locator('#board-view')).toBeVisible();

    // Exercise the same acceptance assertions in BOTH themes and retain
    // the captures. The scheduled board-browser scope gives this test a
    // unique output directory under the lane's artifact root.
    for (const theme of ['light', 'dark']) {
      if (theme === 'dark') await page.locator('#theme-toggle').click();
      if (theme === 'light') await expect(page.locator('html')).not.toHaveClass(/dark/);
      else await expect(page.locator('html')).toHaveClass(/dark/);

      // The settled band is a rolling window: the receipt can sit behind
      // the "+K older settled" expander depending on its recency rank.
      // Expand once so the assertion never depends on fixture ordering.
      await revealAllSettled(page);
      // Reveal FOR GRU so the "never a NEEDS GRU queue entry" assertion is
      // not vacuous against the collapsed default.
      await revealForGru(page);

      // The merged lane with a leftover unacked escalation row is a closed
      // receipt: SETTLED, no signal chip, never a NEEDS GRU queue entry.
      const receipt = page.locator('.board-band--settled .board-job', { hasText: 'Rotate the staging tokens' });
      await expect(receipt).toBeVisible();
      await expect(receipt).toHaveAttribute('data-status', 'merged');
      await expect(receipt.locator('.board-job__signal')).toHaveCount(0);
      await expect(
        page.locator('.board-band--needs-you .board-job', { hasText: 'Rotate the staging tokens' }),
      ).toHaveCount(0);

      // The quota-walled lane shows its true state: waiting on the provider
      // with a live machine alert, so it surfaces under FOR GRU (the
      // needs-you band) — never a bare "working" and never stalled/COLD.
      const walled = page.locator('.board-band--needs-you .board-job', { hasText: 'Migrate the search index' });
      await expect(walled).toBeVisible();
      await expect(walled).toHaveAttribute('data-worker-state', 'waiting');
      await expect(walled.locator('.board-job__status')).toHaveText('waiting · quota wall');
      await expect(walled.locator('.board-job__stale')).toHaveCount(0);

      // COLD is still for genuinely silent working lanes (revealed from
      // the count-only default).
      await revealCold(page);
      const silent = page.locator('.board-band--cold .board-job', { hasText: 'Backfill the audit log' });
      await expect(silent.locator('.board-job__stale')).toHaveText('stalled');
      await expect(silent.locator('.board-job__status')).toHaveText('working');

      // Chip and bands agree: the live machine rows count — the global
      // review escalation (mock-n5) AND the provider-wall stop (mock-n4,
      // machine attention since the owner release), never the merged lane's
      // closed receipt.
      await expect(page.locator('.board-owner__gru')).toHaveText('Gru is handling 2 live alerts');
      // The line is the one NEEDS GRU surface (#400): no hidden duplicate,
      // and its title carries the live-queue explanation.
      await expect(page.locator('#board-unacked')).toHaveCount(0);
      await expect(page.locator('.board-owner__gru')).toHaveAttribute(
        'title',
        /2 live machine-attention notifications awaiting a Gru disposition/,
      );
      // Scoped acceptance clips (tracked-review A10): the full-page capture
      // is taken under sticky chrome that can occlude the IN FLIGHT band,
      // so the NEEDS GRU band and the waiting row get their own clips — the
      // band shows the closed-receipt exclusion, the row shows the
      // stopped-lane waiting state directly. The band sits directly under
      // the sticky command bar, so center each element before its clip — a
      // minimal scroll would leave the bar overlaying the capture.
      const needsGruBand = page.locator('.board-band--needs-you');
      await needsGruBand.evaluate((node) => node.scrollIntoView({ block: 'center' }));
      await needsGruBand.screenshot({ path: testInfo.outputPath(`board-truth-needs-gru-${theme}.png`) });
      await walled.evaluate((node) => node.scrollIntoView({ block: 'center' }));
      await walled.screenshot({ path: testInfo.outputPath(`board-truth-waiting-${theme}.png`) });
      await page.screenshot({ path: testInfo.outputPath(`board-truth-${theme}.png`), fullPage: true });

      // The bell keeps the durable record: the merged lane's leftover row
      // renders as a closed receipt under FEED, not as live NEEDS GRU work.
      await page.locator('#notification-bell').click();
      const closedRow = page.locator('.board-notification[data-receipt="closed"]', {
        hasText: 'Leftover machine escalation on the merged lane',
      });
      await expect(closedRow).toBeVisible();
      await expect(closedRow).toContainText('closed receipt');
      const needsGruSection = page.locator('.board-notification-section').filter({
        has: page.locator('.board-notification-section__head', { hasText: 'NEEDS GRU' }),
      });
      await expect(
        needsGruSection.locator('.board-notification', { hasText: 'Leftover machine escalation on the merged lane' }),
      ).toHaveCount(0);
      // The FEED receipt sits below the panel's scroll fold; bring it into
      // the panel's own view with a natural scroll (no forced clicks) so the
      // retained capture actually witnesses the closed-receipt claim (A6).
      await closedRow.evaluate((node) => node.scrollIntoView({ block: 'center' }));
      await page.screenshot({ path: testInfo.outputPath(`board-truth-${theme}-bell.png`), fullPage: true });
      await page.locator('#notification-bell').click();
    }
  });

  test('section truth: the empty NEEDS GRU clear state holds in light and dark', async ({ page }, testInfo) => {
    await page.setViewportSize({ width: 1440, height: 1200 });
    await pair(page);
    await expect(page.locator('#board-view')).toBeVisible();

    // The clear variant removes every live machine row and needs-you cause,
    // so the calm green empty state (not absence) is what renders.
    try {
      const mode = await page.request.post('http://localhost:8788/__board-mode', {
        headers: { authorization: `Bearer ${MOCK_TOKEN}` },
        data: { mode: 'clear-needs-you' },
      });
      expect(mode.ok()).toBe(true);
      await page.reload();
      await expect(page.locator('#board-view')).toBeVisible();

      for (const theme of ['light', 'dark']) {
        if (theme === 'dark') await page.locator('#theme-toggle').click();
        if (theme === 'light') await expect(page.locator('html')).not.toHaveClass(/dark/);
        else await expect(page.locator('html')).toHaveClass(/dark/);

        // An empty FOR GRU folds into the Empty row: a calm pill whose
        // reason is read aloud and shown on hover.
        const clear = page.locator('#board-section-for-gru.board-folded__pill');
        await expect(clear).toBeVisible();
        await expect(clear.locator('.board-folded__reason')).toHaveText('nothing needs Gru · the crew is on it');
        await expect(page.locator('#board-unacked')).toHaveCount(0);
        // The attention card's Gru line carries the (zero) live machine count.
        await expect(page.locator('.board-owner__gru')).toHaveText('nothing needs Gru either · the crew is on it');
        await page.screenshot({ path: testInfo.outputPath(`board-truth-empty-${theme}.png`), fullPage: true });
      }
    } finally {
      // The mock server is shared across specs: restore the default board
      // so later tests never inherit the clear variant.
      await page.request.post('http://localhost:8788/__board-mode', {
        headers: { authorization: `Bearer ${MOCK_TOKEN}` },
        data: { mode: 'default' },
      });
    }
  });

  test('row disclosure persists per job across a reload (v3)', async ({ page }) => {
    await pair(page);
    await revealForGru(page);
    const job = page.locator('.board-job', { hasText: 'Fix the payment retry loop' });
    await expect(job).toHaveAttribute('data-expanded', 'false');

    // Collapsed board is dramatically shorter than the disclosed detail.
    const collapsedHeight = await page.evaluate(
      () => document.querySelector('#board-jobs')?.scrollHeight ?? 0,
    );
    await job.locator('.board-job__toggle').click();
    await expect(job).toHaveAttribute('data-expanded', 'true');
    await expect(job.locator('.board-lane')).toBeVisible();
    const expandedHeight = await page.evaluate(
      () => document.querySelector('#board-jobs')?.scrollHeight ?? 0,
    );
    expect(expandedHeight).toBeGreaterThan(collapsedHeight);

    // Reload: the expanded job comes back expanded (per-job localStorage).
    // The FOR GRU disclosure itself is session state (j-1064) and starts
    // collapsed again after a reload — reveal it before each assertion.
    await page.reload();
    await revealForGru(page);
    await expect(job).toHaveAttribute('data-expanded', 'true');

    // Collapse it again; the next reload comes back collapsed.
    await job.locator('.board-job__toggle').click();
    await expect(job).toHaveAttribute('data-expanded', 'false');
    await page.reload();
    await revealForGru(page);
    await expect(job).toHaveAttribute('data-expanded', 'false');
    await expect(job.locator('.board-job__body')).toHaveCount(0);
  });

  test('trackers: lane strip, round progress, decisions + unacked, disposed collapse', async ({ page }) => {
    await pair(page);
    await expect(page.locator('#board-view')).toBeVisible();

    // The lane strip lives in the expanded detail (v2 surface, v3 default);
    // the lane's machine rows live in FOR GRU, revealed first.
    await revealForGru(page);
    const card = page.locator('.board-job', { hasText: 'Fix the payment retry loop' });
    await card.locator('.board-job__toggle').click();
    const lane = card.locator('.board-lane');
    await expect(lane).toBeVisible();
    await expect(lane.locator('.board-lane__branch')).toContainText('gru/demo-api-payment-fix');
    await expect(lane.locator('.board-lane__base')).toContainText('abc1234');
    await expect(lane.locator('.board-lane__age')).toContainText('heist');
    await expect(lane.locator('.board-lane__activity')).toContainText('minion');

    // Round header: lens count, blockers, elapsed; chips behind the row.
    const round = card.locator('.board-round__toggle');
    await expect(round).toContainText('/9 lenses');
    await expect(round.locator('.board-round__blockers')).toContainText('1 blocker');
    await expect(round.locator('.board-round__elapsed')).toContainText('elapsed');
    await round.click();
    await expect(page.locator('.board-lens', { hasText: 'blind ×2' })).toBeVisible();
    await expect(page.locator('.board-lens--blocker')).toHaveCount(1);

    // Jev is removed: the health pill has no Jev chip. The needs-Gru
    // number renders once, on the Gru line — no separate tracker chip (#400).
    await expect(page.locator('#command-health')).toBeVisible();
    await expect(page.locator('#command-health')).not.toContainText('Jev');
    await expect(page.locator('#board-decisions')).toHaveCount(0);
    await expect(page.locator('#board-unacked')).toHaveCount(0);
    await expect(page.locator('.board-owner__gru')).toBeVisible();

    // Disposed rows collapse by default behind the toggle on the CREW tab.
    const rail = page.locator('#board-agents');
    // v6.1 ruling 2: the rail tab renders CREW (n) — pinned against the
    // real DOM, not a test fixture (vgap r3). The button's markup carries
    // source whitespace, so assert on the normalized text.
    await expect
      .poll(async () => (await page.locator('#rail-tab-agents').textContent())?.trim() ?? '')
      .toMatch(/^CREW \(\d+\)$/);
    await expect(page.locator('.agents-rail__tabs')).toHaveAttribute('aria-label', 'Crew and transcripts');
    await expect(rail.locator('.board-agent--disposed')).toHaveCount(0);
    const toggle = rail.locator(".board-agent-toggle[data-section='disposed']");
    await expect(toggle).toContainText('1 disposed');
    await toggle.click();
    await expect(rail.locator('.board-agent--disposed')).toHaveCount(1);
    // Streaming silas carries the client-side turn-age counter.
    await expect(rail.locator('.board-agent__age').first()).toContainText('quiet');
  });

  test('minion heist names fit the crew rail on desktop and phone in light and dark', async ({ page }, testInfo) => {
    await pair(page);
    // v6.1 ruling 1: no Chat/Board toggle exists to click — the board is
    // docked beside chat on desktop and is the default view on phones.
    await expect(page.locator('#board-view')).toBeVisible();
    // G5: the authored short name renders as-is (lowercased) with its own
    // four-character suffix; the title-fallback row below stays the legacy
    // path. Two minion rows now exist, so scope each by its displayed name.
    // The authored row sits past the folded crew's first seven: show all.
    await page.locator('#board-agents [data-section="crew-all"]').click();
    const authored = page.locator('#board-agents .board-agent[data-role="minion"]', { hasText: 'api docs pass' });
    await expect(authored.locator('.board-agent__name')).toHaveText('api docs pass');
    await expect(authored.locator('.board-agent__hash')).toHaveText('docs');
    await expect(authored).toHaveAttribute('title', /Docs pass on the public endpoints.*mock-minion-docs/u);
    const row = page.locator('#board-agents .board-agent[data-role="minion"]', { hasText: 'fix the payment retry' });
    await expect(row.locator('.board-agent__name')).toHaveText('fix the payment retry');
    await expect(row.locator('.board-agent__hash')).toHaveText('nion');
    await expect(row).toHaveAttribute('title', /Fix the payment retry loop.*mock-minion/u);
    for (const theme of ['light', 'dark'] as const) {
      if (theme === 'dark') await page.locator('#theme-toggle').click();
      // Label integrity (P13): each pass positively asserts its ACTUAL html
      // theme before any capture named for it — the same pattern the
      // trackers theme test uses. Light is checked, never assumed.
      if (theme === 'dark') {
        await expect(page.locator('html')).toHaveClass(/dark/);
      } else {
        await expect(page.locator('html')).not.toHaveClass(/dark/);
      }
      for (const [viewport, width, height] of [['desktop', 1280, 900], ['phone', 390, 844]] as const) {
        await page.setViewportSize({ width, height });
        if (viewport === 'phone') await row.scrollIntoViewIfNeeded();
        await expect(row).toBeVisible();
        const fits = await row.evaluate((node) => {
          const hash = node.querySelector('.board-agent__hash')!;
          return hash.getBoundingClientRect().right <= node.getBoundingClientRect().right;
        });
        expect(fits).toBe(true);
        await page.screenshot({ path: testInfo.outputPath(`crew-${theme}-${viewport}.png`) });
      }
      await page.setViewportSize({ width: 1280, height: 900 });
    }
  });
  test('crew rail truth (#171): historical sessions collapse behind history; raw-idle open work reads streaming', async ({ page }) => {
    await pair(page);
    await expect(page.locator('#board-view')).toBeVisible();
    const rail = page.locator('#board-agents');

    // One live Silas (mock-silas) — the September Silas epoch and the
    // September minion are VERIFIED-HISTORICAL: not counted as crew, not
    // sorted into it, disclosed behind their own history toggle. The two
    // crew-heist-labels demo minions join the live crew (10).
    await expect
      .poll(async () => (await page.locator('#rail-tab-agents').textContent())?.trim() ?? '')
      .toBe('CREW (10)');
    await expect(rail.locator('.board-agent--historical')).toHaveCount(0);
    const historyToggle = rail.locator(".board-agent-toggle[data-section='history']");
    await expect(historyToggle).toContainText('2 history');
    await historyToggle.click();
    const historical = rail.locator('.board-agent--historical');
    await expect(historical).toHaveCount(2);
    await expect(historical.filter({ hasText: 'Sept 29' }).first()).toBeVisible();
    // The history rows disclose their classification explicitly.
    await expect(historical.first().locator('.board-agent__runtime--historical')).toContainText('history');

    // The misleading-idle defect: mock-gru's raw adapter state is `idle`
    // while supervision sees an open turn + fresh events — the rail must
    // present the work it is doing (streaming + a fresh quiet clock),
    // never a settled idle chip.
    const gru = rail.locator('.board-agent', { hasText: 'gru · chat' });
    await expect(gru.locator('.board-agent__state')).toHaveText('streaming');
    await expect(gru.locator('.board-agent__age')).toContainText(/quiet/);

    // Owner-held stop: the released handle left the record disposed, but
    // the live crew keeps the lane with its stopped mark (never the
    // graveyard behind the disposed toggle).
    // Crew-heist-labels (#141): minion rows display their heist name, not
    // the raw fixture label, so identify the held row by its stable agent
    // id (the same identity the transcript selection keys on).
    // The held lane sits past the folded crew's first four rows: show them all.
    await rail.locator('[data-section="crew-all"]').click();
    const held = rail.locator('[data-agent-id="mock-minion-held"]');
    await expect(held.locator('.board-agent__supervision--alert')).toHaveText('⛔ stopped');
    await expect(rail.locator(".board-agent-toggle[data-section='disposed']")).toContainText('1 disposed');

    // Acceptance evidence: the same truth under the dark theme.
    await page.locator('#theme-toggle').click();
    await expect(page.locator('html')).toHaveClass(/dark/);
    await expect(gru.locator('.board-agent__state')).toHaveText('streaming');
    await expect(historyToggle).toContainText('2 history');
    await expect(historical).toHaveCount(2);
    await page.locator('#theme-toggle').click();

    // Acceptance evidence: the same truth in a narrow phone viewport.
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(gru.locator('.board-agent__state')).toHaveText('streaming');
    await expect(historical).toHaveCount(2);
    await expect(historical.first().locator('.board-agent__runtime--historical')).toContainText('history');
    const fits = await page.evaluate(
      () => document.documentElement.scrollWidth <= document.documentElement.clientWidth,
    );
    expect(fits).toBe(true);
  });

  test('trackers render in dark theme and on a narrow phone viewport', async ({ page }) => {
    await pair(page);
    await revealForGru(page);
    const card = page.locator('.board-job', { hasText: 'Fix the payment retry loop' });
    await card.locator('.board-job__toggle').click();
    await expect(card.locator('.board-lane')).toBeVisible();
    await page.locator('#theme-toggle').click();
    await expect(page.locator('html')).toHaveClass(/dark/);
    // Same tracker surfaces stay rendered with the dark tokens applied.
    await expect(page.locator('#board-wakes')).toBeVisible();
    await expect(card.locator('.board-round__toggle')).toBeVisible();
    await expect(card.locator('.board-lane__age')).toBeVisible();
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(page.locator('#command-health')).toBeVisible();
    // The GRU wake pair is always visible now — an honest empty state.
    await expect(page.locator('#board-wakes')).toBeVisible();
    await expect(page.locator('#board-agents .board-agent').first()).toBeVisible();
    const fits = await page.evaluate(
      () => document.documentElement.scrollWidth <= document.documentElement.clientWidth,
    );
    expect(fits).toBe(true);
  });

  test('transcript drawer: mock transcript lists, opens, searches', async ({ page }) => {
    await pair(page);
    // Transcripts live behind the rail's TRANSCRIPTS tab (v6).
    await page.locator('#rail-tab-transcripts').click();
    const row = page.locator('#board-transcripts .board-agent', { hasText: 'gru' }).first();
    await expect(row).toBeVisible();
    await row.click();
    await expect(page.locator('#transcript-drawer')).toBeVisible();
    await expect(page.locator('.transcript-entry__text').first()).toBeVisible();
    await page.locator('#transcript-search').fill('secret sauce');
    await expect(page.locator('.transcript-match').first()).toBeVisible();
    await page.locator('#transcript-close').click();
    await expect(page.locator('#transcript-drawer')).toBeHidden();
  });
});

test.describe('cockpit layout (v6)', () => {
  test('1440px: three panes + drag splitters; the drag persists, double-click resets, settled window rolls', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await pair(page);

    // All three panes render at once: chat left, board center, agents rail right.
    await expect(page.locator('#chat-main-mount > #chat-view')).toHaveCount(1);
    await expect(page.locator('#board-view')).toBeVisible();
    await expect(page.locator('#agents-rail')).toBeVisible();
    const chatBox = (await page.locator('#chat-main-mount').boundingBox())!;
    const boardBox = (await page.locator('#board-view').boundingBox())!;
    const railBox = (await page.locator('#agents-rail').boundingBox())!;
    expect(chatBox.x + chatBox.width).toBeLessThanOrEqual(boardBox.x);
    expect(boardBox.x + boardBox.width).toBeLessThanOrEqual(railBox.x + 1);

    // Both drag boundaries are live handles.
    const splitter = page.locator('#splitter-chat');
    const railSplitter = page.locator('#splitter-rail');
    await expect(splitter).toBeVisible();
    await expect(railSplitter).toBeVisible();

    // Default chat is ~30% of the container (floored at 420) — wider than v5's 380.
    expect(chatBox.width).toBeGreaterThanOrEqual(420);

    // Drag the chat boundary right: the pane resizes and the pair persists.
    const handle = (await splitter.boundingBox())!;
    await page.mouse.move(handle.x + 2, handle.y + 80);
    await page.mouse.down();
    await page.mouse.move(handle.x + 2 + 140, handle.y + 80, { steps: 6 });
    await page.mouse.up();
    const widened = (await page.locator('#chat-main-mount').boundingBox())!;
    expect(widened.width).toBeGreaterThan(chatBox.width + 100);
    const persisted = await page.evaluate(() => localStorage.getItem('gru-pane-sizes'));
    expect(persisted).not.toBeNull();
    expect(JSON.parse(persisted ?? '{}')).toHaveProperty('cockpit.chat');

    // Reload: the user's widths come back (poll through the 180ms grid tween).
    await page.reload();
    await expect
      .poll(async () => Math.abs((await page.locator('#chat-main-mount').boundingBox())!.width - widened.width))
      .toBeLessThanOrEqual(2);
    const reloaded = (await page.locator('#chat-main-mount').boundingBox())!;
    expect(Math.abs(reloaded.width - widened.width)).toBeLessThanOrEqual(2);

    // Double-click resets both panes to their defaults (settle first so the
    // reset target is measured, not the tween's midpoint).
    const handleAgain = (await splitter.boundingBox())!;
    await page.mouse.dblclick(handleAgain.x + 2, handleAgain.y + 80);
    await expect
      .poll(async () => Math.abs((await page.locator('#chat-main-mount').boundingBox())!.width - chatBox.width))
      .toBeLessThanOrEqual(2);

    // The sticky strip re-measures on an actual pane resize (Perkins r3
    // warning): dragging splitters changes board width WITHOUT a window
    // resize, and the sticky offsets must track the live strip height.
    await expect
      .poll(() =>
        page.evaluate(() => {
          const nav = document.querySelector<HTMLElement>('#board-nav');
          if (nav === null) return false;
          const value = getComputedStyle(document.documentElement).getPropertyValue('--board-nav-h').trim();
          return value === `${nav.offsetHeight}px`;
        }),
      )
      .toBe(true);

    // The settled window rolls (approved j-1064 preview 3): 13 settled → 3
    // rows + a reversible Show older settled expander; expanding reveals
    // all 13 and keeps Show fewer (nothing is deleted).
    await expect(page.locator('.board-band--settled .board-job')).toHaveCount(3);
    const more = page.locator('.board-band--settled .board-band__more');
    await expect(more).toHaveText('Show older settled (+10)');
    await more.click();
    await expect(page.locator('.board-band--settled .board-job')).toHaveCount(13);
    await expect(page.locator('.board-band--settled .board-band__more')).toHaveText('Show fewer');
    await expect(page.locator('.board-band--settled .board-band__more')).toHaveAttribute('aria-expanded', 'true');

    // The cockpit has no brain button (owner, 2026-12-20): the pane head's
    // button collapses the pane to the slim rail (and back); the choice persists.
    await expect(page.locator('#gru-fab')).toBeHidden();
    await page.locator('#chat-collapse').click();
    await expect(page.locator('#console')).toHaveClass(/console--chat-collapsed/);
    await expect(page.locator('#chat-rail')).toBeVisible();
    // The grid column animates (180ms), so poll for the board reclaiming x.
    await expect
      .poll(async () => (await page.locator('#board-view').boundingBox())!.x)
      .toBeLessThan(boardBox.x);
    await page.reload();
    await expect(page.locator('#chat-rail')).toBeVisible();
    await page.locator('#chat-rail').click();
    await expect(page.locator('#chat-main-mount > #chat-view')).toHaveCount(1);
    await expect(page.locator('#chat-rail')).toBeHidden();
  });

  test('1100px cockpit edge: three panes, floor widths hold, no horizontal overflow', async ({ page }) => {
    await page.setViewportSize({ width: 1100, height: 800 });
    await pair(page);

    await expect(page.locator('#chat-main-mount > #chat-view')).toHaveCount(1);
    await expect(page.locator('#splitter-chat')).toBeVisible();
    await expect(page.locator('#splitter-rail')).toBeVisible();
    const chatBox = (await page.locator('#chat-main-mount').boundingBox())!;
    expect(chatBox.width).toBeGreaterThanOrEqual(420);
    const railBox = (await page.locator('#agents-rail').boundingBox())!;
    expect(railBox.width).toBeGreaterThanOrEqual(240);
    const fits = await page.evaluate(
      () => document.documentElement.scrollWidth <= document.documentElement.clientWidth,
    );
    expect(fits).toBe(true);
  });

  test('1000px two-pane: board + rail, FAB opens the dimmed overlay chat', async ({ page }) => {
    await page.setViewportSize({ width: 1000, height: 800 });
    await pair(page);

    // The chat panel lives in the overlay sheet; the board + rail hold the page.
    await expect(page.locator('#chat-sheet #chat-view')).toHaveCount(1);
    await expect(page.locator('#board-view')).toBeVisible();
    await expect(page.locator('#agents-rail')).toBeVisible();
    await expect(page.locator('#splitter-chat')).toBeHidden();

    await page.locator('#gru-fab').click();
    await expect(page.locator('#chat-sheet')).toHaveAttribute('data-open', 'true');
    await expect(page.locator('#chat-scrim')).toBeVisible();
    await expect(page.locator('#chat-input')).toBeVisible();
    // The board is still rendered behind the dim.
    await expect(page.locator('#board-view')).toBeVisible();
    await page.locator('#chat-scrim').click();
    await expect(page.locator('#chat-sheet')).toHaveAttribute('data-open', 'false');
    await expect(page.locator('#chat-scrim')).toBeHidden();
  });

  test('single column at 800px: rail stacks below, FAB overlay sheet over the board', async ({ page }) => {
    await page.setViewportSize({ width: 800, height: 700 });
    await pair(page);

    const mainBox = (await page.locator('.board-main').boundingBox())!;
    const sideBox = (await page.locator('#agents-rail').boundingBox())!;
    expect(sideBox.y).toBeGreaterThanOrEqual(mainBox.y + mainBox.height - 1);

    await page.locator('#gru-fab').click();
    await expect(page.locator('#chat-sheet')).toHaveAttribute('data-open', 'true');
    await expect(page.locator('#chat-scrim')).toBeVisible();
    await expect(page.locator('#board-view')).toBeVisible();
    await expect(page.locator('#chat-input')).toBeVisible();
    await page.locator('#chat-sheet-grip').click();
    await expect(page.locator('#chat-sheet')).toHaveAttribute('data-open', 'false');
  });
});

test.describe('chat pane reflow (owner heist)', () => {
  /** Long enough to overflow any pane width if it did not wrap. */
  const LONG_TOKEN = 'x'.repeat(180);
  const LONG_CODE = `const token = "${'q'.repeat(140)}";`;
  const LONG_TABLE = [
    '| endpoint | method | description |',
    '| --- | --- | --- |',
    `| /api/${'p'.repeat(90)} | POST | ${'w'.repeat(90)} |`,
  ].join('\n');

  /** The pane, the log and every block that once scrolled internally must
   * fit their own boxes — AND no element may escape the log's clip edge
   * (wrapping, never clipping). */
  async function assertChatReflows(page: Page, label: string): Promise<void> {
    const facts = await page.evaluate(() => {
      const log = document.getElementById('chat-log') as HTMLElement;
      const pane = document.getElementById('chat-view') as HTMLElement;
      const sheet = document.getElementById('chat-sheet') as HTMLElement;
      const logRect = log.getBoundingClientRect();
      const clipped: string[] = [];
      const scrollers: string[] = [];
      for (const el of log.querySelectorAll(
        '.md-code, .md-table, .tool-line, .notice-line, .msg',
      )) {
        const rect = el.getBoundingClientRect();
        if (rect.width > 0 && rect.right > logRect.right + 1) {
          clipped.push(`${el.className || el.tagName} +${Math.round(rect.right - logRect.right)}px`);
        }
        if (el.scrollWidth > el.clientWidth + 1) {
          scrollers.push(`${el.className || el.tagName} ${el.scrollWidth}>${el.clientWidth}`);
        }
      }
      return {
        logSW: log.scrollWidth,
        logCW: log.clientWidth,
        paneSW: pane.scrollWidth,
        paneCW: pane.clientWidth,
        sheetOpen: sheet.dataset.open === 'true' && sheet.contains(pane),
        sheetSW: sheet.scrollWidth,
        sheetCW: sheet.clientWidth,
        clipped,
        scrollers,
      };
    });
    expect(facts.logSW, `${label}: #chat-log scrolls horizontally`).toBeLessThanOrEqual(facts.logCW);
    expect(facts.paneSW, `${label}: #chat-view scrolls horizontally`).toBeLessThanOrEqual(facts.paneCW);
    if (facts.sheetOpen) {
      expect(facts.sheetSW, `${label}: #chat-sheet scrolls horizontally`).toBeLessThanOrEqual(
        facts.sheetCW,
      );
    }
    expect(facts.clipped, `${label}: content escapes the log`).toEqual([]);
    expect(facts.scrollers, `${label}: blocks scroll internally`).toEqual([]);
  }

  async function sendStress(page: Page, text: string, marker: string): Promise<void> {
    await page.locator('#chat-input').fill(text);
    await page.locator('#chat-send').click();
    const reply = page.locator('.msg--gru', { hasText: marker }).last();
    await expect(reply).toBeVisible();
    await expect(reply).not.toHaveClass(/msg--streaming/);
  }

  /** ONE reply carrying every shape that used to overflow the pane: an
   * unbroken token, a fenced code line, a wide table — plus the mock's dev
   * stress control fitting the tool + error line with unbreakable tokens
   * (the log-level overflow this heist fixes). */
  async function sendStressReply(page: Page): Promise<void> {
    const stress = await page.request.post('http://localhost:8788/__stress', {
      headers: { authorization: `Bearer ${MOCK_TOKEN}` },
      data: { tool: `mcp__${'x'.repeat(90)}`, error: `failed: /opt/minion/${'y'.repeat(90)}` },
    });
    expect(stress.ok()).toBe(true);
    await sendStress(
      page,
      `reflow-all ${LONG_TOKEN}\n\n\`\`\`\n${LONG_CODE}\n\`\`\`\n\n${LONG_TABLE}\n\ntail after table`,
      'reflow-all',
    );
    // Clean-chat clause (owner 2026-09-23): tool lines sit in a collapsed
    // service band — one tap reveals the machinery, exactly as the first
    // smoke test does. Expand before the assertions AND the reflow sweep so
    // the long unbroken tokens are measured in their real, expanded layout.
    const toolBand = page.locator('.service-band', {
      has: page.locator('.tool-line', { hasText: 'mcp__' }),
    });
    await expect(toolBand).toHaveCount(1);
    const bandHead = toolBand.locator('.service-band__head');
    // Guard the toggle state so a future already-expanded default cannot
    // silently collapse the band (and measure the wrong layout).
    await expect(bandHead).toHaveAttribute('aria-expanded', 'false');
    await bandHead.click();
    await expect(bandHead).toHaveAttribute('aria-expanded', 'true');
    await expect(page.locator('.tool-line', { hasText: 'mcp__' })).toBeVisible();
    await expect(page.locator('.tool-line', { hasText: 'failed:' })).toBeVisible();
  }

  test('stress content reflows at floor/default/ceiling through a live drag, light and dark', async ({ page }) => {
    const reset = await page.request.post('http://localhost:8788/__reset', {
      headers: { authorization: `Bearer ${MOCK_TOKEN}` },
    });
    expect(reset.ok()).toBe(true);

    // 1920px keeps floor/default/ceiling distinct: 420 / ~30% / 640.
    await page.setViewportSize({ width: 1920, height: 1000 });
    await pair(page);
    await sendStressReply(page);
    await assertChatReflows(page, '1920 default pane');
    const defaultWidth = (await page.locator('#chat-main-mount').boundingBox())!.width;

    // ONE live drag: floor first, ceiling second, asserting mid-gesture.
    // The floor move stays INSIDE the viewport — a pointer moved off-screen
    // delivers no further pointermove events to the page.
    // Resolve the drag target AT ACTION TIME (whole-900 browser red): the
    // raw cached-box sequence could miss the 4px handle when the page
    // settled between measuring and pressing. hover() scrolls the handle
    // into view, waits for stability and verifies the point actually hits
    // the element; the engagement gate then fails AT the gesture with a
    // named cause instead of a muted 5s width-poll timeout.
    const handle = page.locator('#splitter-chat');
    await handle.hover();
    const box = (await handle.boundingBox())!;
    await page.mouse.down();
    await expect(page.locator('[data-pane-dragging]')).toHaveCount(1);
    await page.mouse.move(box.x + box.width / 2 - 400, box.y + 120, { steps: 8 });
    await expect
      .poll(async () => (await page.locator('#chat-main-mount').boundingBox())!.width)
      .toBeLessThan(defaultWidth - 100);
    await assertChatReflows(page, 'live drag at the floor');
    await page.mouse.move(box.x + box.width / 2 + 600, box.y + 120, { steps: 8 });
    await expect
      .poll(async () => (await page.locator('#chat-main-mount').boundingBox())!.width)
      .toBeGreaterThan(defaultWidth + 60);
    await assertChatReflows(page, 'live drag at the ceiling');
    await page.mouse.up();

    // Dark theme keeps the same wrap contract.
    await page.locator('#theme-toggle').click();
    await expect(page.locator('html')).toHaveClass(/dark/);
    await assertChatReflows(page, 'dark theme, wide pane');
    await page.locator('#theme-toggle').click();
    await expect(page.locator('html')).not.toHaveClass(/dark/);
  });

  test('stress content reflows inside the tablet drawer and the phone sheet', async ({ page }) => {
    const reset = await page.request.post('http://localhost:8788/__reset', {
      headers: { authorization: `Bearer ${MOCK_TOKEN}` },
    });
    expect(reset.ok()).toBe(true);

    await page.setViewportSize({ width: 1000, height: 800 });
    await pair(page);
    await page.locator('#gru-fab').click();
    await expect(page.locator('#chat-sheet')).toHaveAttribute('data-open', 'true');
    await sendStressReply(page);
    await assertChatReflows(page, '1000px overlay drawer');

    await page.setViewportSize({ width: 390, height: 844 });
    await assertChatReflows(page, '390px bottom sheet');
  });
});

test.describe('themes', () => {
  // Hermetic snapshots: reset the mock log so prior tests' history
  // cannot leak into the frame.
  test.beforeEach(async ({ request }) => {
    const reset = await request.post('http://localhost:8788/__reset', {
      headers: { authorization: `Bearer ${MOCK_TOKEN}` },
    });
    expect(reset.ok()).toBe(true);
  });

  test('light default, dark toggle persists, both snapshotted', async ({ page }) => {
    await pair(page);
    await sendAndWaitReply(page, 'theme check');

    // The whole-page capture must not race the board's owner band: the
    // reply wait above covers the chat only (observed RED under load: the
    // capture missed the band while the DOM already had it). Synchronize
    // on the band's authoritative rows before the screenshot.
    await expect(page.locator('#board-owner .board-owner__row')).toHaveCount(2);
    await expect(
      page.locator('#board-owner .board-owner__row', { hasText: 'Fix the payment retry loop' }),
    ).toBeVisible();

    // Whole-page captures must be scroll-invariant: interacting with the
    // composer can scroll the scrollable shell, and a non-zero page scroll
    // moves the content (and the sticky band head) under the capture —
    // observed as RED with the owner band scrolled away. Pin the origin.
    await page.evaluate(() => window.scrollTo(0, 0));
    await expect(page.locator('html')).not.toHaveClass(/dark/);
    // Message times change every run: mask them (the times test above
    // covers their content).
    const times = page.locator('.msg-stamp');
    // The mask target must exist, or a vanished time would pass unseen.
    await expect(times).toHaveCount(2);
    await expect(page).toHaveScreenshot('chat-light.png', { maxDiffPixelRatio: 0.02, mask: [times] });

    await page.locator('#theme-toggle').click();
    await page.evaluate(() => window.scrollTo(0, 0));
    await expect(page.locator('html')).toHaveClass(/dark/);
    await expect(times).toHaveCount(2);
    await expect(page).toHaveScreenshot('chat-dark.png', { maxDiffPixelRatio: 0.02, mask: [times] });

    await page.reload();
    await expect(page.locator('html')).toHaveClass(/dark/);
  });
});

test.describe('phone chrome', () => {
  /** The document must never scroll sideways: the AC number, verbatim. */
  async function assertNoHorizontalOverflow(page: Page): Promise<void> {
    const { scrollWidth, clientWidth } = await page.evaluate(() => ({
      scrollWidth: document.documentElement.scrollWidth,
      clientWidth: document.documentElement.clientWidth,
    }));
    expect(
      scrollWidth,
      `document scrolls sideways: ${scrollWidth} > ${clientWidth}`,
    ).toBeLessThanOrEqual(clientWidth);
  }

  /** Visible AND horizontally inside the viewport (x-axis only: the nav
   * can wrap and the page can scroll vertically, so vertical position is
   * deliberately not asserted here) — no clipped chrome controls. */
  async function assertReachable(page: Page, selector: string): Promise<void> {
    const loc = page.locator(selector);
    await expect(loc).toBeVisible();
    const box = await loc.boundingBox();
    expect(box, `${selector} rendered`).not.toBeNull();
    const vw = await page.evaluate(() => document.documentElement.clientWidth);
    expect(box!.x, `${selector} left edge on screen`).toBeGreaterThanOrEqual(0);
    expect(box!.x + box!.width, `${selector} right edge on screen`).toBeLessThanOrEqual(vw);
  }

  const CHROME_CONTROLS = ['#theme-toggle', '#settings-toggle', '#sound-toggle', '.room-tabs a[data-room="plan"]', '.room-tabs a[data-room="build"]'];

  /** Top-anchored overlays must clear the sticky chrome (the command bar)
   * at whatever height it wraps to. The
   * clearance is DERIVED from the measured chrome (--chrome-h, set by
   * watchChromeHeight in ui/chrome-height.ts), not a static token, so a wrapped nav at any
   * width — including 320-383px where it takes three rows — is covered.
   * Returns the measurements so callers can pin further invariants. */
  async function assertOverlaysClearNav(page: Page, label: string): Promise<void> {
    // #board-view's .reveal animates a transform for 0.4s; a running
    // transform makes board-view the absolute panel's containing block
    // and would mask a too-small top. Wait it out so both overlays are
    // measured against the viewport like in steady state.
    await page.waitForFunction(
      () => getComputedStyle(document.querySelector('#board-view')!).transform === 'none',
      undefined,
      { timeout: 5_000 },
    );
    const m = await page.evaluate(() => {
      // The command bar is the only sticky chrome (cockpit rework).
      const bar = document.querySelector('.command-bar')!.getBoundingClientRect().bottom;
      return {
        chromeBottom: bar,
        panelTop: document.querySelector('#notification-panel')!.getBoundingClientRect().top,
        toastTop: document.querySelector('#toasts')!.getBoundingClientRect().top,
      };
    });
    expect(m.panelTop, `${label}: notification panel clears the nav`).toBeGreaterThanOrEqual(m.chromeBottom);
    expect(m.toastTop, `${label}: toast stack clears the nav`).toBeGreaterThanOrEqual(m.chromeBottom);
  }

  test('nav fits the phone: zero horizontal overflow on chat and board, every control reachable', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 390, height: 844 });

    // Chat surface (pre-pair the same chrome renders over the pairing card).
    await page.goto('/');
    await expect(page.locator('#pairing-view')).toBeVisible();
    await assertNoHorizontalOverflow(page);
    // No tagline (#693): the PLAN and BUILD tabs take a full-width row of
    // their own under the brand and the buttons.
    const bar = await barFootprint(page);
    expect(bar.tagline, 'no tagline').toBe(false);
    expect(bar.rows, "the bar's rows").toEqual([['brand', 'buttons'], ['tabs']]);
    for (const selector of CHROME_CONTROLS) {
      await assertReachable(page, selector);
    }

    // Board surface (paired mobile: board is the default view, bell shows).
    await pairMobile(page);
    await expect(page.locator('#board-view')).toBeVisible();
    await expect(page.locator('#notification-bell')).toBeVisible();
    await assertNoHorizontalOverflow(page);
    for (const selector of [...CHROME_CONTROLS, '#notification-bell']) {
      await assertReachable(page, selector);
    }

    // Perkins r1 blocker: the clearance overrides are load-bearing — open
    // the panel and prove both top-anchored overlays sit below the nav.
    await page.locator('#notification-bell').click();
    await expect(page.locator('.board-notification').first()).toBeVisible();
    await assertOverlaysClearNav(page, '390px');
    // Overflow is asserted WHILE the panel is open too (it is right-anchored
    // at min(420px, 100vw - 32px); this keeps that true by test, not luck).
    await assertNoHorizontalOverflow(page);
    await page.locator('#notification-bell').click();

    // Chat surface, paired: the phone chat is the corner-bubble sheet.
    await page.locator('#gru-fab').click();
    await expect(page.locator('#chat-sheet')).toHaveAttribute('data-open', 'true');
    await assertNoHorizontalOverflow(page);
    await page.locator('#chat-sheet-grip').click();
    await expect(page.locator('#chat-sheet')).toHaveAttribute('data-open', 'false');
    await assertNoHorizontalOverflow(page);
  });

  // Issue #28: the nav wraps to three rows below 384px, and the 561-768px
  // band has a different nav height again. Sweep every interesting width
  // with the panel OPEN so the clearance can never rest on one viewport.
  for (const width of [320, 360, 375, 383, 384, 390, 480, 560, 561, 640, 700, 768]) {
    test(`overlays clear the nav and nothing overflows at ${width}px (panel open)`, async ({ page }) => {
      await page.setViewportSize({ width, height: 844 });
      await pairMobile(page);
      await expect(page.locator('#notification-bell')).toBeVisible();
      for (const selector of [...CHROME_CONTROLS, '#notification-bell']) {
        await assertReachable(page, selector);
      }
      await page.locator('#notification-bell').click();
      await expect(page.locator('.board-notification').first()).toBeVisible();
      await assertOverlaysClearNav(page, `${width}px`);
      await assertNoHorizontalOverflow(page);
    });
  }

  test('the open notification panel stays below the sticky nav after the board scrolls', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 500 });
    await pairMobile(page);
    // Force a scrollable document regardless of mock board content.
    await page.evaluate(() => {
      const filler = document.createElement('div');
      filler.id = 'scroll-filler';
      filler.style.height = '3000px';
      document.querySelector('.app-main')!.appendChild(filler);
    });
    await page.locator('#notification-bell').click();
    await expect(page.locator('.board-notification').first()).toBeVisible();
    await assertOverlaysClearNav(page, 'scrollY 0');
    await page.evaluate(() => window.scrollTo(0, 400));
    expect(await page.evaluate(() => window.scrollY)).toBeGreaterThan(0);
    await assertOverlaysClearNav(page, 'scrollY 400');
    await assertNoHorizontalOverflow(page);
  });

  test('561px band: the single-row nav still fits without overflow or clipped controls', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 561, height: 844 });
    await page.goto('/');
    await expect(page.locator('#pairing-view')).toBeVisible();
    await assertNoHorizontalOverflow(page);
    // No tagline (#693): below 720px the PLAN and BUILD tabs take a
    // full-width row of their own under the brand and the buttons.
    const bar = await barFootprint(page);
    expect(bar.tagline, 'no tagline').toBe(false);
    expect(bar.rows, "the bar's rows").toEqual([['brand', 'buttons'], ['tabs']]);
    for (const selector of CHROME_CONTROLS) {
      await assertReachable(page, selector);
    }

    // Paired, the bell joins the nav — the worst-case (widest) header.
    await pairMobile(page);
    await expect(page.locator('#board-view')).toBeVisible();
    await expect(page.locator('#notification-bell')).toBeVisible();
    await assertNoHorizontalOverflow(page);
    for (const selector of [...CHROME_CONTROLS, '#notification-bell']) {
      await assertReachable(page, selector);
    }
  });
});
