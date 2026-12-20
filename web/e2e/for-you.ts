import type { Locator, Page } from '@playwright/test';

/**
 * FOR YOU on PLAN (owner ruling 2026-12-19, option A): BUILD's band of the
 * plan shown, at the head of the right column from 1100px (owner
 * 2026-12-20). The "Waiting on you" chip, its list and "Answer the deck"
 * it replaced are gone.
 */

/** The band's row of a kind: board, questions, conflict, build,
 * repository, pr, or answered (yellow). */
export function forYouRow(page: Page, kind: string): Locator {
  return page.locator(`#plan-for-you .plan-fy__row[data-kind="${kind}"]`);
}

/** A row's one button. */
export function forYouAct(page: Page, kind: string): Locator {
  return forYouRow(page, kind).locator('.plan-fy__act');
}

/** "Answer the questions": the deck, at the first card that waits. */
export async function answerQuestions(page: Page): Promise<void> {
  await forYouAct(page, 'questions').click();
}
