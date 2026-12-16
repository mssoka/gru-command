import { expect, test, type Page } from '@playwright/test';
import { resizeTo, taglineFit } from './tagline-fit.js';

/**
 * The Plan room page (#693) against the mock's plan routes and scripted
 * planner (web/mock/plans.ts): BUILD → PLAN, start a plan, talk to the
 * planner and watch her reply arrive word by word, the Blueprint she wrote,
 * the address that reloads to the same plan, the question deck, and a
 * phone-width room.
 */

const MOCK_TOKEN = process.env.GRU_MOCK_TOKEN ?? 'dev-token';
const MOCK_BASE = 'http://localhost:8788';

async function control(page: Page, route: string): Promise<void> {
  const response = await page.request.post(`${MOCK_BASE}${route}`, { headers: { authorization: `Bearer ${MOCK_TOKEN}` } });
  expect(response.status(), route).toBe(200);
}

async function pair(page: Page): Promise<void> {
  await page.goto('/');
  await expect(page.locator('#pairing-view')).toBeVisible();
  await page.locator('#pair-token').fill(MOCK_TOKEN);
  await page.locator('#pair-submit').click();
  await expect(page.locator('#chat-view')).toBeVisible();
}

async function startPlan(page: Page, name: string): Promise<void> {
  await expect(page.locator('#plan-new-form')).toBeVisible();
  await page.locator('#plan-new-name').fill(name);
  await page.locator('#plan-new-start').click();
  await expect(page).toHaveURL(/\/plan\/plan-[0-9a-f]{12}$/u);
  await expect(page.locator('#plan-scope')).toContainText(`about ${name} only`);
}

/** A plan with her first two cards waiting: "Where does the list live?"
 * (options, her pick A shared account) and "How do you two sign in?" (keep). */
async function planWithCards(page: Page, name: string): Promise<void> {
  await pair(page);
  await page.goto('/plan');
  await startPlan(page, name);
  await page.locator('#plan-input').fill('A household app that knows what is in the pantry.');
  await page.locator('#plan-send').click();
  await expect(page.locator('#plan-waiting .plan-q')).toHaveCount(2);
  await expect(page.locator('#plan-turn')).toHaveText('ready');
}

/** Records every stamp the deck puts on a card, in the page. */
async function recordStamps(page: Page): Promise<void> {
  await page.evaluate(() => {
    const seen: string[] = [];
    (window as unknown as { deckStamps: string[] }).deckStamps = seen;
    new MutationObserver((records) => {
      for (const record of records) {
        for (const node of record.addedNodes) {
          if (node instanceof HTMLElement && node.classList.contains('plan-deck__stamp')) seen.push(`${node.className}|${node.textContent}`);
        }
      }
    }).observe(document.querySelector('.plan-deck__stage')!, { subtree: true, childList: true });
  });
}

async function stamps(page: Page): Promise<string[]> {
  return page.evaluate(() => (window as unknown as { deckStamps: string[] }).deckStamps);
}

test.beforeEach(async ({ page }) => {
  await control(page, '/__reset');
});

test('BUILD → PLAN: start a plan, her reply streams in, the Blueprint renders, and the address reopens the plan', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await pair(page);
  // BUILD is the room shown; PLAN is a plain link to its own address.
  await expect(page.locator('#command-bar .room-switch [aria-current="page"]')).toHaveText('BUILD');
  await page.locator('#command-bar .room-switch a[data-room="plan"]').click();
  await expect(page).toHaveURL(/\/plan$/u);
  await expect(page.locator('#command-bar .room-switch [aria-current="page"]')).toHaveText('PLAN');

  // No plans yet: the room opens on the form.
  await startPlan(page, 'Pantry Pal');
  await expect(page.locator('#plan-doc-body')).toContainText('No Blueprint yet.');
  await expect(page.locator('#plan-turn')).toHaveText('ready');

  // Her turn is held after her last word, so her live words are on screen
  // for as long as the test looks.
  await control(page, '/__plan-turn-hold');
  await page.locator('#plan-input').fill('A household app that knows what is in the pantry. We keep buying doubles.');
  await page.locator('#plan-send').click();
  await expect(page.locator('#plan-input')).toHaveValue('');
  await expect(page.locator('#plan-log .plan-msg--owner')).toHaveText('A household app that knows what is in the pantry. We keep buying doubles.');
  const live = page.locator('#plan-live');
  await expect(live).toBeVisible();
  await expect(page.locator('#plan-turn')).toHaveText('thinking');
  await expect(live).toContainText('Got it. Before I draft more');
  await expect(live).toContainText('two questions in your deck.');
  await expect(page.locator('#plan-log .plan-msg--planner:not(#plan-live)')).toHaveCount(0);
  // She writes as she works, as the real planner does: the Blueprint and
  // her cards arrive with a `plan` event while she is still thinking, and
  // that read does not end her turn on screen.
  await expect(page.locator('#plan-doc-title')).toHaveText('Blueprint · revision 1');
  await expect(page.locator('#plan-waiting .plan-q')).toHaveCount(2);
  await expect(page.locator('#plan-turn')).toHaveText('thinking');
  await expect(live).toBeVisible();
  await expect(live).toContainText('two questions in your deck.');

  await control(page, '/__plan-turn-release');
  const reply = page.locator('#plan-log .plan-msg--planner:not(#plan-live)');
  await expect(reply).toHaveCount(1);
  await expect(reply).toContainText('I have started the Blueprint and put two questions in your deck.');
  await expect(live).toBeHidden();
  await expect(page.locator('#plan-turn')).toHaveText('ready');

  // The Blueprint she wrote, formatted, and what now waits on the owner.
  await expect(page.locator('#plan-doc-title')).toHaveText('Blueprint · revision 1');
  await expect(page.locator('#plan-doc-body .md-h1')).toHaveText('Pantry Pal');
  await expect(page.locator('#plan-doc-body li').first()).toHaveText('R1 Both people see the same list on their own phone.');
  await expect(page.locator('#plan-waiting .plan-q')).toHaveCount(2);
  await expect(page.locator('#plan-waiting .plan-q').first()).toContainText("Margo's pick: A shared account");
  await expect(page.locator('#plan-waiting-count')).toHaveText('2 for you');
  await expect(page.locator('#plan-picker option:checked')).toHaveText('Pantry Pal · 2 for you');

  // The plan's own address reloads to the same plan, conversation and all.
  const address = page.url();
  await page.reload();
  await expect(page).toHaveURL(address);
  await expect(page.locator('#plan-doc-title')).toHaveText('Blueprint · revision 1');
  await expect(page.locator('#plan-log .plan-msg:not(#plan-live)')).toHaveCount(2);

  // BUILD is the cockpit, as it was.
  await page.locator('#command-bar .room-switch a[data-room="build"]').click();
  await expect(page).toHaveURL(/\/$/u);
  await expect(page.locator('#board-view')).toBeVisible();
});

test('a turn that fails says so and leaves the message owed; asking again gets her reply', async ({ page }) => {
  await pair(page);
  await page.goto('/plan');
  await startPlan(page, 'Invoice export');
  await control(page, '/__plan-turn-fail');
  await page.locator('#plan-input').fill('Exports for the accountant, monthly.');
  await page.locator('#plan-input').press('Enter');
  await expect(page.locator('#plan-log .plan-msg--notice')).toContainText('Margo stopped before she finished');
  await expect(page.locator('#plan-retry')).toBeVisible();
  await expect(page.locator('#plan-retry')).toContainText('Margo has not answered your last message.');
  await page.locator('#plan-retry button').click();
  await expect(page.locator('#plan-log .plan-msg--planner:not(#plan-live)')).toHaveCount(1);
  await expect(page.locator('#plan-retry')).toBeHidden();
  await expect(page.locator('#plan-doc-title')).toHaveText('Blueprint · revision 1');
});

test('on a phone the room is one column with no sideways scroll, and the switch stays inside the brand', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await pair(page);
  await page.goto('/plan');
  await startPlan(page, 'A plan with a rather long name for a small screen');
  await page.locator('#plan-input').fill('Short idea.');
  await page.locator('#plan-send').click();
  await expect(page.locator('#plan-doc-title')).toHaveText('Blueprint · revision 1');
  const geometry = await page.evaluate(() => {
    const box = (selector: string) => document.querySelector(selector)!.getBoundingClientRect();
    return {
      overflow: document.documentElement.scrollWidth > document.documentElement.clientWidth,
      talk: box('#plan-talk'),
      doc: box('#plan-doc'),
      side: box('#plan-side'),
      brand: box('.command-bar__brand'),
      rooms: box('.room-switch'),
      send: box('#plan-send'),
    };
  });
  expect(geometry.overflow).toBe(false);
  // One column: the conversation, then the Blueprint, then what waits.
  expect(geometry.doc.top).toBeGreaterThanOrEqual(geometry.talk.bottom - 1);
  expect(geometry.side.top).toBeGreaterThanOrEqual(geometry.doc.bottom - 1);
  expect(Math.abs(geometry.doc.left - geometry.talk.left)).toBeLessThanOrEqual(1);
  expect(geometry.send.right).toBeLessThanOrEqual(390);
  expect(geometry.rooms.top).toBeGreaterThanOrEqual(geometry.brand.top);
  expect(geometry.rooms.bottom).toBeLessThanOrEqual(geometry.brand.bottom + 1);
});

/** Every 20px from 360 to 1920: the tagline costs the PLAN bar nothing. */
async function sweepPlanBar(page: Page, label: string): Promise<void> {
  let shown = 0;
  for (let width = 360; width <= 1920; width += 20) {
    await resizeTo(page, width, 900);
    const fit = await taglineFit(page);
    expect(fit.height, `${label}, ${width}px: the bar as tall as with the tagline off`).toBe(fit.off);
    expect(fit.pieces, `${label}, ${width}px: nothing else in the bar moved, grew or shrank`).toBe(fit.piecesOff);
    if (fit.shown) {
      expect(fit.beside, `${label}, ${width}px: the tagline beside the switch`).toBe(true);
      shown += 1;
    }
  }
  // Where there is room, it shows.
  expect(shown, `${label}: widths with the tagline`).toBeGreaterThan(0);
}

test('the tagline never adds a row to the PLAN bar, with one short plan name or one of 80 characters, at 360–1920px (#693)', async ({ page }) => {
  await pair(page);
  await page.goto('/plan');
  await startPlan(page, 'Pantry Pal');
  await expect(page.locator('#plan-picker option:checked')).toHaveText('Pantry Pal');
  await sweepPlanBar(page, 'one short name');

  // The longest name a plan takes, with two cards waiting in the picker.
  const long = 'Pantry Pal: one shared shopping list for two phones, and what is in the cupboard';
  expect(long).toHaveLength(80);
  await control(page, '/__reset');
  await resizeTo(page, 1440, 900);
  await page.goto('/plan');
  await startPlan(page, long);
  await page.locator('#plan-input').fill('A household app that knows what is in the pantry.');
  await page.locator('#plan-send').click();
  await expect(page.locator('#plan-picker option:checked')).toHaveText(`${long} · 2 for you`);
  await sweepPlanBar(page, '80 characters');
});

test('resizing the paired BUILD window from 360 to 1920px and back raises no window error: each fit of the tagline ends on the layout it leaves (#693)', async ({ page }) => {
  // A fit that ended on the other state's layout handed the bar's next
  // ResizeObserver a size that is not drawn, and Chrome reported a
  // "ResizeObserver loop" as a window error event.
  await page.addInitScript(() => {
    const seen: string[] = [];
    (window as unknown as { windowErrors: string[] }).windowErrors = seen;
    window.addEventListener('error', (event) => seen.push(event.message));
  });
  await page.setViewportSize({ width: 360, height: 900 });
  await pair(page);
  await expect(page.locator('#command-health')).toBeVisible();
  const frame = (): Promise<void> => page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));
  let shown = 0;
  for (const widths of [[360, 1920, 4], [1920, 360, -4]] as const) {
    const [from, to, step] = widths;
    for (let width = from; step > 0 ? width <= to : width >= to; width += step) {
      await page.setViewportSize({ width, height: 900 });
      if (width % 40 === 0) {
        await frame();
        if ((await taglineFit(page)).shown) shown += 1;
      }
    }
  }
  // The last frames drawn, and any error they raise delivered.
  await frame();
  await frame();
  // The sweep went through widths where the tagline shows and where it hides.
  expect(shown, 'widths with the tagline shown').toBeGreaterThan(0);
  expect(shown, 'widths with the tagline hidden').toBeLessThan(80);
  expect(await page.evaluate(() => (window as unknown as { windowErrors: string[] }).windowErrors)).toEqual([]);
});

test('on a phone PLAN and BUILD each take a tap 24px tall or more, and the switch is drawn as before', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  for (const address of ['/', '/plan']) {
    await page.goto(address);
    const rooms = await page.evaluate(() => [...document.querySelectorAll<HTMLElement>('#command-bar .room-switch__room')].map((room) => {
      const box = room.getBoundingClientRect();
      const x = box.left + box.width / 2;
      // Every pixel row through the middle of the room that a tap there reaches.
      let taps = 0;
      for (let y = Math.floor(box.top) - 20; y <= Math.ceil(box.bottom) + 20; y += 1) {
        const hit = document.elementFromPoint(x, y + 0.5);
        if (hit !== null && room.contains(hit)) taps += 1;
      }
      return { room: room.textContent, taps, drawn: box.height, switch: room.parentElement!.getBoundingClientRect().height };
    }));
    expect(rooms.map((room) => room.room), address).toEqual(['PLAN', 'BUILD']);
    for (const room of rooms) {
      expect(room.taps, `${address} ${room.room}: tap height`).toBeGreaterThanOrEqual(24);
      expect({ drawn: room.drawn, switch: room.switch }, `${address} ${room.room}: drawn`).toEqual({ drawn: 14, switch: 18 });
    }
  }
});

test('the question deck: ask about a card, park it, change one, lock in her pick, then Change from the end screen', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  // Motion off where only the outcome matters; on again for the stamp.
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await planWithCards(page, 'Pantry Pal');
  await page.locator('#plan-deck-open').click();
  const layer = page.locator('#plan-deck-layer');
  const question = layer.locator('.plan-deck__question');
  await expect(layer).toBeVisible();
  await expect(layer.locator('.plan-deck__title')).toHaveText('Pantry Pal · Margo has 2 questions for you');
  await expect(question).toHaveText('Where does the list live?');
  // Her pick is chosen already, and the card has the focus, so keys work.
  await expect(layer.locator('[data-choice="shared"]')).toHaveAttribute('aria-checked', 'true');
  await expect(layer.locator('.plan-deck__card')).toBeFocused();

  // C opens the one box without typing a "c" into it.
  const box = layer.locator('[data-deck-field="note"]');
  await page.keyboard.press('c');
  await expect(box).toBeFocused();
  await expect(box).toHaveValue('');
  await page.keyboard.type('What does the server cost?');
  await expect(box).toHaveValue('What does the server cost?');
  // "Ask Margo first" sends the words as a message about this card.
  await control(page, '/__plan-turn-hold');
  await layer.getByRole('button', { name: 'Ask Margo first' }).click();
  await expect(layer.locator('.plan-deck__notice')).toHaveText('You asked Margo: “What does the server cost?” She answers in the conversation; this card stays open.');
  await expect(box).toHaveValue('');
  const asked = page.locator('#plan-log .plan-msg--owner').last();
  await expect(asked).toContainText('About: Where does the list live?');
  await expect(asked).toContainText('What does the server cost?');
  // Her answer is in the conversation behind the deck; the turn is held
  // after her last word, then let go.
  await expect(page.locator('#plan-live')).toContainText('Noted. I have added that to the Blueprint (revision 2).');
  await control(page, '/__plan-turn-release');
  await expect(page.locator('#plan-log .plan-msg--planner:not(#plan-live)')).toHaveCount(2);
  await expect(question).toHaveText('Where does the list live?');

  // Park it: the next card comes up, and the parked one comes round again at the end.
  await layer.getByRole('button', { name: 'Park it' }).click();
  await expect(question).toHaveText('How do you two sign in?');
  await expect(page.locator('#plan-waiting .plan-q').last()).toContainText('Where does the list live?');

  // 2 is "Change it": the "What instead?" field takes the focus, empty, and
  // holds exactly what is typed. Enter locks it in.
  await page.keyboard.press('2');
  const instead = layer.locator('[data-deck-field="words"]');
  await expect(instead).toBeFocused();
  await expect(instead).toHaveValue('');
  await page.keyboard.type('A four-digit code');
  await expect(instead).toHaveValue('A four-digit code');
  await page.keyboard.press('Enter');
  await expect(question).toHaveText('Where does the list live?');
  await expect(layer.locator('.plan-deck__head .lbl').first()).toHaveText('Question 2 of 2');

  // Lock in her pick with motion on: the card is stamped, then the deck is cleared.
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await recordStamps(page);
  await layer.getByRole('button', { name: 'Lock it in' }).click();
  const end = layer.locator('.plan-deck__card--end');
  await expect(end).toBeVisible();
  expect(await stamps(page)).toEqual(['plan-deck__stamp plan-deck__stamp--done|Agreed']);
  await expect(end.locator('.plan-deck__question')).toHaveText(/^2 answers in \d+ seconds?$/u);
  await expect(end.locator('.plan-deck__sum-row')).toHaveText([
    /How do you two sign in\?Change to: A four-digit code/u,
    /Where does the list live\?A shared account/u,
  ]);

  // Change reopens an answer; keeping her assumption this time is recorded.
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await end.getByRole('button', { name: 'Change your answer to: How do you two sign in?' }).click();
  await expect(layer.locator('.plan-deck__head .lbl').first()).toHaveText('Changing your answer');
  await expect(instead).toHaveValue('A four-digit code');
  await layer.locator('[data-choice="keep"]').click();
  await layer.getByRole('button', { name: 'Lock it in' }).click();
  await expect(end.locator('.plan-deck__sum-row').first()).toContainText('Sign in with a link sent by email · kept');

  // Done: the deck goes, and the Decided list holds both answers.
  await end.getByRole('button', { name: 'Done' }).click();
  await expect(layer).toBeHidden();
  await expect(page.locator('#plan-waiting-count')).toHaveText('nothing');
  await expect(page.locator('#plan-deck-open')).toBeHidden();
  await expect(page.locator('#plan-decided .plan-q')).toHaveText([
    /Where does the list live\?A shared account/u,
    /How do you two sign in\?Sign in with a link sent by email · kept/u,
  ]);
});

test('dark theme: a disabled button in the room keeps a solid fill, never a faded yellow', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await pair(page);
  await page.goto('/plan');
  await startPlan(page, 'Pantry Pal');
  const planId = new URL(page.url()).pathname.split('/').at(-1)!;
  const archived = await page.request.post(`${MOCK_BASE}/api/plans/${planId}/archive`, { headers: { authorization: `Bearer ${MOCK_TOKEN}` } });
  expect(archived.status()).toBe(200);
  await page.reload();
  if (!(await page.locator('html').getAttribute('class') ?? '').includes('dark')) await page.locator('#theme-toggle').click();
  await expect(page.locator('html')).toHaveClass(/\bdark\b/u);
  const send = page.locator('#plan-send');
  await expect(send).toBeDisabled();
  // She takes no more messages: a quiet "archived" chip, not a green "ready".
  await expect(page.locator('#plan-turn')).toHaveText('archived');
  // Past the theme's colour transition: the fill it settles on.
  await expect.poll(() => send.evaluate((node) => {
    const probe = document.createElement('i');
    probe.style.background = 'var(--soft)';
    document.body.append(probe);
    const soft = getComputedStyle(probe).backgroundColor;
    probe.remove();
    const style = getComputedStyle(node);
    return { opacity: style.opacity, solid: style.backgroundColor === soft };
  })).toEqual({ opacity: '1', solid: true });
});

test('dark theme: no deck control fades or dims its yellow while a card is sent, stamped and flown off', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await planWithCards(page, 'Pantry Pal');
  await page.locator('#theme-toggle').click();
  await expect(page.locator('html')).toHaveClass(/\bdark\b/u);
  await page.locator('#plan-deck-open').click();
  const layer = page.locator('#plan-deck-layer');
  await expect(layer.locator('.plan-deck__question')).toHaveText('Where does the list live?');
  // The page behind is covered, not veiled: its yellows never show through.
  expect(await layer.evaluate((node) => getComputedStyle(node).backgroundColor)).toMatch(/^rgb\(/u);
  await recordStamps(page);
  // Watch every change in the deck: an animation or transition of opacity
  // or filter, or a control drawn below full opacity, is a dimmed yellow on
  // the dark card (owner ruling: no muddy brown).
  await page.evaluate(() => {
    const fades: string[] = [];
    (window as unknown as { deckFades: string[] }).deckFades = fades;
    const stage = document.querySelector<HTMLElement>('.plan-deck__stage')!;
    const name = (node: Element): string => `${node.tagName.toLowerCase()}.${[...node.classList].join('.')}`;
    const look = (): void => {
      for (const animation of stage.getAnimations({ subtree: true })) {
        const effect = animation.effect as KeyframeEffect | null;
        const target = effect?.target ?? null;
        const properties = animation instanceof CSSTransition
          ? [animation.transitionProperty]
          : (effect?.getKeyframes() ?? []).flatMap((frame) => Object.keys(frame));
        for (const property of properties) {
          if (/opacity|filter/u.test(property)) fades.push(`${target === null ? '?' : name(target)} animates ${property}`);
        }
      }
      for (const control of stage.querySelectorAll('.plan-deck__tile, .plan-deck__btn, .plan-deck__pick, .plan-deck__says')) {
        for (let node: Element | null = control; node !== null && node !== stage; node = node.parentElement) {
          const style = getComputedStyle(node);
          if (Number(style.opacity) < 1 || style.filter !== 'none') fades.push(`${name(control)} drawn at opacity ${style.opacity}, filter ${style.filter} (on ${name(node)})`);
        }
      }
    };
    new MutationObserver(look).observe(stage, { subtree: true, childList: true, attributes: true, attributeFilter: ['class', 'aria-disabled', 'aria-busy', 'inert'] });
  });
  const fades = async (): Promise<string[]> => page.evaluate(() => [...new Set((window as unknown as { deckFades: string[] }).deckFades)]);
  await layer.getByRole('button', { name: 'Lock it in' }).click();
  await expect(layer.locator('.plan-deck__question')).toHaveText('How do you two sign in?');
  await page.keyboard.press('Enter');
  await expect(layer.locator('.plan-deck__card--end')).toBeVisible();
  expect(await stamps(page)).toEqual(['plan-deck__stamp plan-deck__stamp--done|Agreed', 'plan-deck__stamp plan-deck__stamp--done|Kept']);
  expect(await fades()).toEqual([]);
});
