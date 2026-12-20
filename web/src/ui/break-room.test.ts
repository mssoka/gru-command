// @vitest-environment happy-dom

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { el } from './dom.js';
import {
  BREAK_ROOM_GIF_PLACE_KEY,
  BreakRoomPanel,
  giphyQueries,
  giphySearchUrl,
  lessonExcerpt,
  parseGiphySearchResponse,
  sameBreakRoomView,
  type BreakRoomFetch,
} from './break-room.js';
import type { BreakRoomView } from '../lib/board-protocol.js';
import type { StorageLike } from '../theme.js';

const KEY = 'test-giphy-key';
const PAGE = 'https://giphy.com/gifs/RespectiveCollective-banana-minions-minion-PB5sbdP2vrdiLPimkh';
const MP4 = 'https://media1.giphy.com/media/PB5sbdP2vrdiLPimkh/200.mp4';
const GIF = 'https://media1.giphy.com/media/PB5sbdP2vrdiLPimkh/200w.gif';
const STILL = 'https://media1.giphy.com/media/PB5sbdP2vrdiLPimkh/200_s.gif';
const CARD = { adage: 'Knocking harder will not open a door that is locked until morning.', source: 'gru' as const, gif: ['waiting', 'sleepy'] };

function view(overrides: Partial<BreakRoomView> = {}): BreakRoomView {
  return {
    date: '2026-12-19',
    lesson: {
      chapter: 'ops',
      chapterTitle: 'Ops chapter',
      slug: 'retry-bounded',
      text: 'Keep retries bounded. ' + 'A retry without a deadline is a second bug that compounds while the queue grows and every worker waits for the same stuck provider. '.repeat(2),
    },
    giphyApiKey: KEY,
    ...overrides,
  };
}

function giphyItem(overrides: Record<string, unknown> = {}) {
  return {
    id: 'PB5sbdP2vrdiLPimkh',
    title: 'Banana Minions GIF by Respective',
    url: PAGE,
    user: { display_name: 'Respective' },
    images: {
      fixed_height: { mp4: MP4, url: GIF },
      fixed_height_still: { url: STILL },
    },
    ...overrides,
  };
}

function giphyBody(items: readonly ReturnType<typeof giphyItem>[] = [giphyItem()]) {
  return { data: items };
}

function response(body: unknown, ok = true, status = 200): Promise<Response> {
  return Promise.resolve({ ok, status, json: async () => body } as Response);
}

function memoryStorage(initial: Record<string, string> = {}): StorageLike & { map: Map<string, string> } {
  const map = new Map(Object.entries(initial));
  return {
    map,
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => { map.set(key, value); },
    removeItem: (key) => { map.delete(key); },
  };
}

async function flush(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 0));
}

/** Stand-ins for the page's `online` and `visibilitychange` events. */
function pageEvents(visibility: DocumentVisibilityState = 'visible') {
  const windowTarget = new EventTarget();
  const documentTarget = Object.assign(new EventTarget(), { visibilityState: visibility });
  return {
    window: windowTarget,
    document: documentTarget,
    online: () => windowTarget.dispatchEvent(new Event('online')),
    show: () => {
      documentTarget.visibilityState = 'visible';
      documentTarget.dispatchEvent(new Event('visibilitychange'));
    },
  };
}

function mountPanel(overrides: {
  fetchImpl?: BreakRoomFetch;
  reducedMotion?: () => boolean;
  storage?: StorageLike | null;
  events?: ReturnType<typeof pageEvents>;
  now?: () => number;
} = {}): { mount: HTMLElement; panel: BreakRoomPanel } {
  const mount = el('section', 'break-room');
  document.body.replaceChildren(mount);
  return {
    mount,
    panel: new BreakRoomPanel(mount, {
      fetchImpl: overrides.fetchImpl,
      reducedMotion: overrides.reducedMotion,
      storage: overrides.storage,
      events: overrides.events ?? pageEvents(),
      ...(overrides.now === undefined ? {} : { now: overrides.now }),
    }),
  };
}

describe('Break Room helpers', () => {
  it('asks GIPHY for exactly one minion GIF at the day\'s place in the top 25, with only the fields the card shows', () => {
    const url = new URL(giphySearchUrl('a key&more', '2026-12-19'));
    expect(url.origin + url.pathname).toBe('https://api.giphy.com/v1/gifs/search');
    expect(url.searchParams.get('api_key')).toBe('a key&more');
    expect(url.searchParams.get('q')).toBe('minions');
    expect(url.searchParams.get('rating')).toBe('pg');
    // One result (about 10 KB) instead of 25 (about 237 KB): GIPHY picks,
    // the board neither filters nor reorders its results.
    expect(url.searchParams.get('limit')).toBe('1');
    expect(url.searchParams.get('offset')).toBe('22');
    // Every rendition stays (no bundle): the reduced-motion still is one.
    expect(url.searchParams.get('fields')).toBe('title,url,user,images');
    expect(url.searchParams.get('bundle')).toBeNull();
    const offsets = new Set<string>();
    for (let day = 10; day <= 28; day += 1) {
      const offset = Number(new URL(giphySearchUrl('k', `2026-12-${day}`)).searchParams.get('offset'));
      expect(offset).toBeGreaterThanOrEqual(0);
      expect(offset).toBeLessThan(25);
      offsets.add(String(offset));
    }
    expect(offsets.size).toBeGreaterThan(5);
  });

  it('validates GIPHY media, page links, credit and media fallbacks', () => {
    const pick = parseGiphySearchResponse(giphyBody());
    expect(pick).toEqual({
      title: 'Banana Minions GIF by Respective',
      credit: 'Banana Minions GIF by Respective',
      pageUrl: PAGE,
      mp4Url: MP4,
      gifUrl: GIF,
      stillUrl: STILL,
    });
    expect(parseGiphySearchResponse(giphyBody([giphyItem({ url: 'https://evil.test/gif' })]))?.pageUrl).toBeNull();
    expect(parseGiphySearchResponse({ data: [{ images: { fixed_height: { url: 'http://media.giphy.com/x.gif' } } }] })).toBeNull();
    expect(parseGiphySearchResponse({ data: [{ images: {} }] })).toBeNull();
    expect(parseGiphySearchResponse(null)).toBeNull();
    // GIPHY's own order stands: the first usable result is the one shown.
    const second = giphyItem({ id: 'second', title: 'Laughing Minions', url: 'https://giphy.com/gifs/minions-laugh' });
    const list = giphyBody([second, giphyItem()]);
    expect(parseGiphySearchResponse(list)?.title).toBe('Laughing Minions');
  });

  it('excerpts a long lesson without losing the full text', () => {
    expect(lessonExcerpt('  One   line.\n  Still one line. ')).toEqual({ text: 'One line. Still one line.', hasMore: false });
    const long = 'Keep retries bounded. ' + 'A retry without a deadline is a second bug that compounds while the queue grows and every worker waits for the same stuck provider. '.repeat(2);
    expect(lessonExcerpt(long).text).toBe('Keep retries bounded.');
    expect(lessonExcerpt(long).hasMore).toBe(true);
    const runOn = 'word '.repeat(80);
    const cut = lessonExcerpt(runOn);
    expect(cut.hasMore).toBe(true);
    expect(cut.text.endsWith('…')).toBe(true);
    expect(cut.text.length).toBeLessThanOrEqual(181);
  });

  it('compares snapshot blocks by day, key and lesson', () => {
    expect(sameBreakRoomView(null, null)).toBe(true);
    expect(sameBreakRoomView(view(), view())).toBe(true);
    expect(sameBreakRoomView(view(), view({ giphyApiKey: null }))).toBe(false);
    expect(sameBreakRoomView(view(), view({ lesson: null }))).toBe(false);
  });

  it('searches the card\'s moods in order, then plain "minions", each one GIF at the day\'s place in its top 5', () => {
    const url = new URL(giphySearchUrl('k', '2026-12-19', 'oops'));
    expect(url.searchParams.get('q')).toBe('minions oops');
    expect(url.searchParams.get('limit')).toBe('1');
    expect(Number(url.searchParams.get('offset'))).toBeLessThan(5);
    expect(url.searchParams.get('fields')).toBe('title,url,user,images');
    expect(giphyQueries(view({ card: { adage: CARD.adage, source: 'gru', gif: ['oops', 'waiting', 'oops'] } }))).toEqual(['oops', 'waiting', null]);
    expect(giphyQueries(view())).toEqual([null]);
    expect(sameBreakRoomView(view({ card: CARD }), view({ card: CARD }))).toBe(true);
    expect(sameBreakRoomView(view({ card: CARD }), view({ card: { ...CARD, adage: 'Another day, another lesson worth keeping.' } }))).toBe(false);
    expect(sameBreakRoomView(view({ card: CARD }), view({ card: { ...CARD, gif: ['panic'] } }))).toBe(false);
  });
});

describe('Break Room panel', () => {
  beforeEach(() => {
    document.body.replaceChildren();
  });

  it('hides with no block, and renders the lesson alone with no GIPHY key', async () => {
    const fetchImpl = vi.fn();
    const { mount, panel } = mountPanel({ fetchImpl: fetchImpl as unknown as BreakRoomFetch });
    panel.render(null);
    expect(mount.childElementCount).toBe(0);
    panel.render(view({ giphyApiKey: null }));
    expect(mount.querySelector('.break-room__lesson')?.textContent).toContain('Keep retries bounded.');
    expect(mount.querySelector('.break-room__more')).not.toBeNull();
    expect(mount.querySelector('.break-room__source')?.textContent).toBe('Book of Lessons · Ops chapter');
    expect(mount.querySelector('.break-room__media')).toBeNull();
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('fetches one GIPHY minion GIF and renders attribution, credit and media', async () => {
    const fetchImpl = vi.fn(async () => response(giphyBody()));
    const { mount, panel } = mountPanel({ fetchImpl, reducedMotion: () => false });
    panel.render(view());
    await flush();
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const url = new URL(String((fetchImpl.mock.calls[0] as unknown[])[0]));
    expect(url.hostname).toBe('api.giphy.com');
    expect(url.searchParams.get('api_key')).toBe(KEY);
    expect(url.searchParams.get('q')).toBe('minions');
    expect(url.searchParams.get('rating')).toBe('pg');
    expect(url.searchParams.get('limit')).toBe('1');
    expect(url.searchParams.get('offset')).toBe('22');
    const video = mount.querySelector<HTMLVideoElement>('video.break-room__gif');
    expect(video).not.toBeNull();
    expect(video?.autoplay).toBe(true);
    expect(video?.muted).toBe(true);
    expect(video?.loop).toBe(true);
    expect(video?.poster).toBe(STILL);
    expect(video?.querySelector('source')?.src).toBe(MP4);
    expect(mount.querySelector('.break-room__attribution')?.textContent).toBe('Powered by GIPHY');
    expect(mount.querySelector<HTMLAnchorElement>('.break-room__attribution')?.href).toBe('https://giphy.com/');
    const credit = mount.querySelector<HTMLAnchorElement>('.break-room__credit');
    expect(credit?.textContent).toBe('Banana Minions GIF by Respective');
    expect(credit?.href).toBe(PAGE);
    // A repeated snapshot with the same block leaves the media and call alone.
    panel.render(view());
    await flush();
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(mount.querySelector('video.break-room__gif')).toBe(video);
  });

  it('renders the still rendition under prefers-reduced-motion', async () => {
    const fetchImpl = vi.fn(async () => response(giphyBody()));
    const { mount, panel } = mountPanel({ fetchImpl, reducedMotion: () => true });
    panel.render(view());
    await flush();
    expect(mount.querySelector('video')).toBeNull();
    const img = mount.querySelector<HTMLImageElement>('img.break-room__gif');
    expect(img?.src).toBe(STILL);
    expect(img?.alt).toBe('Banana Minions GIF by Respective');
  });

  it('falls back to the lesson alone when GIPHY fails or returns junk', async () => {
    const fetchImpl = vi.fn(async () => response({ message: 'nope' }, false, 500));
    const { mount, panel } = mountPanel({ fetchImpl });
    panel.render(view());
    await flush();
    expect(mount.querySelector('.break-room__lesson')).not.toBeNull();
    expect(mount.querySelector('.break-room__note')?.textContent).toBe('GIPHY unavailable — lesson only.');
    expect(mount.querySelector('.break-room__attribution')).toBeNull();
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('collapses without fetching, persists the state, and fetches on expand', async () => {
    const storage = memoryStorage({ 'gru-break-room-collapsed': '1' });
    const fetchImpl = vi.fn(async () => response(giphyBody()));
    const { mount, panel } = mountPanel({ fetchImpl, storage });
    panel.render(view());
    await flush();
    expect(fetchImpl).not.toHaveBeenCalled();
    const body = mount.querySelector<HTMLElement>('.break-room__body')!;
    expect(body.hidden).toBe(true);
    const toggle = mount.querySelector<HTMLButtonElement>('.break-room__toggle')!;
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    toggle.click();
    await flush();
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(body.hidden).toBe(false);
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    expect(storage.map.has('gru-break-room-collapsed')).toBe(false);
    expect(mount.querySelector('video.break-room__gif')).not.toBeNull();
  });

  it('retries a failed call when the page comes back online, and when it is shown again', async () => {
    let calls = 0;
    const fetchImpl = vi.fn(async () => {
      calls += 1;
      if (calls === 1) throw new TypeError('Failed to fetch');
      if (calls === 2) return response({ message: 'busy' }, false, 503);
      return response(giphyBody());
    });
    const events = pageEvents();
    const { mount, panel } = mountPanel({ fetchImpl, events, reducedMotion: () => false });
    panel.render(view());
    await flush();
    expect(mount.querySelector('.break-room__note')?.textContent).toBe('GIPHY unavailable — lesson only.');
    events.online();
    await flush();
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(mount.querySelector('.break-room__note')?.textContent).toBe('GIPHY unavailable — lesson only.');
    events.show();
    await flush();
    expect(fetchImpl).toHaveBeenCalledTimes(3);
    expect(mount.querySelector('video.break-room__gif')).not.toBeNull();
    // A success settles it: later signals make no call.
    events.online();
    events.show();
    await flush();
    expect(fetchImpl).toHaveBeenCalledTimes(3);
  });

  it('retries on a later snapshot no sooner than 30 s after the last try, at most 3 calls per card', async () => {
    let now = 1_000_000;
    const fetchImpl = vi.fn(async () => response({ message: 'busy' }, false, 429));
    const events = pageEvents();
    const { panel } = mountPanel({ fetchImpl, events, now: () => now });
    panel.render(view());
    await flush();
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    panel.render(view()); // the next snapshot, too soon
    await flush();
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    now += 30_000;
    panel.render(view());
    await flush();
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    events.online();
    await flush();
    expect(fetchImpl).toHaveBeenCalledTimes(3);
    now += 60_000;
    panel.render(view());
    events.online();
    events.show();
    await flush();
    expect(fetchImpl).toHaveBeenCalledTimes(3);
    // A new card (the next day) starts its own count.
    panel.render(view({ date: '2026-12-20' }));
    await flush();
    expect(fetchImpl).toHaveBeenCalledTimes(4);
  });

  it('never retries an answer that will not change: a refused key or no usable GIF', async () => {
    for (const answer of [() => response({ message: 'Unauthorized' }, false, 403), () => response(giphyBody([]))]) {
      const fetchImpl = vi.fn(async () => answer());
      const events = pageEvents();
      const { panel } = mountPanel({ fetchImpl, events, now: () => 0 });
      panel.render(view());
      await flush();
      events.online();
      events.show();
      panel.render(view());
      await flush();
      expect(fetchImpl).toHaveBeenCalledTimes(1);
    }
  });

  it('a retry answered after the card was rebuilt is dropped (generation guard)', async () => {
    const answers: Array<(value: Response) => void> = [];
    let calls = 0;
    const fetchImpl = vi.fn(() => {
      calls += 1;
      if (calls === 1) return Promise.reject(new TypeError('Failed to fetch'));
      return new Promise<Response>((resolve) => { answers.push(resolve); });
    });
    const events = pageEvents();
    const { mount, panel } = mountPanel({ fetchImpl, events, reducedMotion: () => false });
    panel.render(view());
    await flush();
    events.online(); // the retry is in flight…
    await flush();
    panel.render(view({ giphyApiKey: null })); // …when the key is removed
    answers[0]!({ ok: true, status: 200, json: async () => giphyBody() } as Response);
    await flush();
    expect(mount.querySelector('.break-room__media')).toBeNull();
    expect(mount.querySelector('video')).toBeNull();
  });

  it('does not retry while collapsed, and retries when expanded again', async () => {
    let calls = 0;
    const fetchImpl = vi.fn(async () => {
      calls += 1;
      if (calls === 1) throw new TypeError('Failed to fetch');
      return response(giphyBody());
    });
    const events = pageEvents();
    const { mount, panel } = mountPanel({ fetchImpl, events, reducedMotion: () => false });
    panel.render(view());
    await flush();
    const toggle = mount.querySelector<HTMLButtonElement>('.break-room__toggle')!;
    toggle.click(); // collapse
    events.online();
    await flush();
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    toggle.click(); // expand
    await flush();
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(mount.querySelector('video.break-room__gif')).not.toBeNull();
  });

  it('shows the day\'s adage, with the verbatim lesson and its chapter one click away', () => {
    const { mount, panel } = mountPanel({ fetchImpl: vi.fn() as unknown as BreakRoomFetch });
    panel.render(view({ giphyApiKey: null, card: CARD }));
    expect(mount.querySelector('.break-room__lesson')?.textContent).toBe(`“${CARD.adage}”`);
    expect(mount.querySelector('.break-room__byline')?.textContent).toBe('— Gru');
    const more = mount.querySelector<HTMLDetailsElement>('.break-room__more');
    expect(more?.open).toBe(false);
    expect(more?.querySelector('summary')?.textContent).toBe('Read the lesson');
    expect(more?.querySelector('.break-room__more-text')?.textContent).toBe(view().lesson?.text);
    expect(more?.querySelector('.break-room__source')?.textContent).toBe('Book of Lessons · Ops chapter');
    // GC's own words for the mood carry no byline: Gru did not write them.
    panel.render(view({ giphyApiKey: null, card: { ...CARD, source: 'code' } }));
    expect(mount.querySelector('.break-room__lesson')?.textContent).toBe(`“${CARD.adage}”`);
    expect(mount.querySelector('.break-room__byline')).toBeNull();
    // A server from before the card: the lesson's own excerpt, as before.
    panel.render(view({ giphyApiKey: null }));
    expect(mount.querySelector('.break-room__lesson')?.textContent).toBe('“Keep retries bounded.”');
  });

  it('moves to the next mood when one has no GIF, ends on plain "minions", and remembers the place for the day', async () => {
    const asked: string[] = [];
    const fetchImpl = vi.fn(async (url: string) => {
      const q = new URL(url).searchParams.get('q') ?? '';
      asked.push(q);
      return response(q === 'minions sleepy' ? giphyBody() : giphyBody([]));
    });
    const storage = memoryStorage();
    const { mount, panel } = mountPanel({ fetchImpl, storage, reducedMotion: () => false });
    panel.render(view({ card: CARD }));
    await flush();
    expect(asked).toEqual(['minions waiting', 'minions sleepy']);
    expect(mount.querySelector('video.break-room__gif')).not.toBeNull();
    // A reload the same day starts where the GIF was found.
    const again = mountPanel({ fetchImpl, storage, reducedMotion: () => false });
    again.panel.render(view({ card: CARD }));
    await flush();
    expect(asked).toEqual(['minions waiting', 'minions sleepy', 'minions sleepy']);
    expect(storage.map.get(BREAK_ROOM_GIF_PLACE_KEY)).toBe(JSON.stringify({ card: '2026-12-19|waiting,sleepy', index: 1 }));
    // Another day starts at the first mood again.
    const nextDay = mountPanel({ fetchImpl, storage, reducedMotion: () => false });
    nextDay.panel.render(view({ date: '2026-12-20', card: CARD }));
    await flush();
    expect(asked.slice(3)).toEqual(['minions waiting', 'minions sleepy']);
    // No GIF for any mood or for plain "minions": the lesson alone.
    asked.length = 0;
    const none = mountPanel({ fetchImpl: vi.fn(async (url: string) => { asked.push(new URL(url).searchParams.get('q') ?? ''); return response(giphyBody([])); }) });
    none.panel.render(view({ date: '2026-12-21', card: CARD }));
    await flush();
    expect(asked).toEqual(['minions waiting', 'minions sleepy', 'minions']);
    expect(none.mount.querySelector('.break-room__note')?.textContent).toBe('GIPHY unavailable — lesson only.');
  });

  it('a failure stops the walk, and the retry goes on from the mood that failed', async () => {
    const asked: string[] = [];
    let failNext = true;
    const fetchImpl = vi.fn(async (url: string) => {
      const q = new URL(url).searchParams.get('q') ?? '';
      asked.push(q);
      if (q === 'minions sleepy' && failNext) {
        failNext = false;
        return response({ message: 'busy' }, false, 429);
      }
      return response(q === 'minions sleepy' ? giphyBody() : giphyBody([]));
    });
    const events = pageEvents();
    const { mount, panel } = mountPanel({ fetchImpl, events, reducedMotion: () => false });
    panel.render(view({ card: CARD }));
    await flush();
    expect(asked).toEqual(['minions waiting', 'minions sleepy']);
    expect(mount.querySelector('.break-room__note')).not.toBeNull();
    events.online();
    await flush();
    expect(asked).toEqual(['minions waiting', 'minions sleepy', 'minions sleepy']);
    expect(mount.querySelector('video.break-room__gif')).not.toBeNull();
  });

  it('shows the whole GIF in its frame: contained, never cropped', () => {
    const file = [join(process.cwd(), 'src/styles/components.css'), join(process.cwd(), 'web/src/styles/components.css')].find((path) => existsSync(path))!;
    const css = readFileSync(file, 'utf8');
    const rule = (/\.break-room__gif\s*\{([^}]*)\}/u.exec(css)?.[1] ?? '').replace(/\s+/gu, ' ');
    // GIPHY's fixed_height renditions measured 160 to 484 px wide at 200 px
    // tall: cover in the 280:200 frame cut up to 44% of one.
    expect(rule).toContain('object-fit: contain;');
    expect(rule).not.toContain('cover');
  });
});

describe('where the Break Room sits in the crew rail', () => {
  it('index.html: right under the crew list and above Managed repositories, so a long repository list never hides it', () => {
    const doc = new DOMParser().parseFromString(readFileSync('index.html', 'utf8'), 'text/html');
    const rail = doc.getElementById('agents-rail');
    if (rail === null) throw new Error('index.html: no #agents-rail');
    const panels = [...rail.children].map((child) => child.id).filter((id) => id !== '');
    expect(panels).toEqual(['board-agents', 'board-break-room', 'board-repos', 'board-transcripts']);
    expect(doc.getElementById('rail-tab-agents')?.getAttribute('aria-controls')).toBe('board-agents board-break-room board-repos');
  });
});
