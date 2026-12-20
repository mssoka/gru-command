import { expect, type Page, type Route } from '@playwright/test';

/**
 * The Break Room's browser fixture, shared by its spec and BUILD's
 * one-scrollbar spec: the mock's board modes, pairing, and GIPHY routed
 * here, so no call ever leaves the machine.
 */

export const MOCK_TOKEN = process.env.GRU_MOCK_TOKEN ?? 'dev-token';
export const MOCK_BASE = 'http://localhost:8788';
export const AUTH = { authorization: `Bearer ${MOCK_TOKEN}` };
export const ADAGE = 'Knocking harder will not open a door that is locked until morning.';

/** A 1×1 transparent PNG for every routed media file. */
const PIXEL = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=', 'base64');

export interface GiphyCall {
  readonly q: string | null;
  readonly limit: string | null;
  readonly key: string | null;
  readonly fields: string | null;
  readonly referer: string | undefined;
}

/** Route every GIPHY host: the search answers per mood, media is a pixel. */
export async function fakeGiphy(page: Page): Promise<GiphyCall[]> {
  const calls: GiphyCall[] = [];
  await page.route(/^https:\/\/([a-z0-9-]+\.)*giphy\.com\//u, async (route: Route) => {
    const url = new URL(route.request().url());
    if (url.hostname === 'api.giphy.com') {
      const q = url.searchParams.get('q');
      calls.push({
        q,
        limit: url.searchParams.get('limit'),
        key: url.searchParams.get('api_key'),
        fields: url.searchParams.get('fields'),
        referer: route.request().headers()['referer'],
      });
      const data = q === 'minions waiting'
        ? [{
            title: 'Waiting Minions GIF',
            url: 'https://giphy.com/gifs/minions-waiting-fake',
            user: { display_name: 'Fake Studio' },
            images: {
              fixed_height: { mp4: 'https://media.giphy.com/media/fake/200.mp4', url: 'https://media.giphy.com/media/fake/200.gif' },
              fixed_height_still: { url: 'https://media.giphy.com/media/fake/200_s.gif' },
            },
          }]
        : [];
      await route.fulfill({ json: { data, meta: { status: 200 } } });
      return;
    }
    if (url.pathname.endsWith('.mp4')) {
      await route.fulfill({ status: 404, body: '' });
      return;
    }
    await route.fulfill({ status: 200, contentType: 'image/png', body: PIXEL });
  });
  return calls;
}

export async function boardMode(page: Page, mode: 'default' | 'break-room' | 'busy-rail'): Promise<void> {
  const response = await page.request.post(`${MOCK_BASE}/__board-mode`, { headers: AUTH, data: { mode } });
  expect(response.ok(), `board mode ${mode} accepted`).toBe(true);
}

export async function pair(page: Page): Promise<void> {
  await page.goto('/');
  await expect(page.locator('#pairing-view')).toBeVisible();
  await page.locator('#pair-token').fill(MOCK_TOKEN);
  await page.locator('#pair-submit').click();
  await expect(page.locator('#board-view')).toBeVisible();
}
