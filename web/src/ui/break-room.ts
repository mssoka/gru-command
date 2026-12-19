/**
 * Crew-rail Break Room: today's Book of Lessons entry plus one daily
 * minion GIF from GIPHY. The card lives below Managed repositories, hides
 * when the snapshot carries no breakRoom block (older servers / lessons
 * off), and fallback to the lesson alone when no key is configured or
 * GIPHY cannot answer.
 *
 * GIPHY's API terms: calls are client-side, API responses and media URLs
 * are not cached or proxied, and every rendered GIF shows the GIPHY
 * attribution and the creator/page credit. Keeping the fetched media in
 * this panel's DOM for the page view is the only retention; a reload
 * makes a fresh call (well inside the beta key's 100/hour limit).
 *
 * A call that fails for a passing reason (no network, a 429 or a 5xx) is
 * tried again when the page comes back online, is shown again, is
 * expanded, or gets a later snapshot (no sooner than 30 s after the last
 * try), at most 3 calls per card in all; an answer that will not change
 * (a refused key, no usable GIF) is not.
 */

import type { BreakRoomLessonView, BreakRoomView } from '../lib/board-protocol.js';
import type { StorageLike } from '../theme.js';
import { el } from './dom.js';

export const BREAK_ROOM_COLLAPSED_KEY = 'gru-break-room-collapsed';
export const GIPHY_SEARCH_URL = 'https://api.giphy.com/v1/gifs/search';
export const GIPHY_TAG = 'minions';
export const GIPHY_RATING = 'pg';
/** The card's own link; GIPHY's attribution marks link to giphy.com. */
const GIPHY_HOME_URL = 'https://giphy.com/';

export type BreakRoomFetch = (url: string, init?: RequestInit) => Promise<Response>;

/** GIPHY calls one card may make, the first included. */
export const BREAK_ROOM_GIF_ATTEMPTS = 3;
/** The least time between a failed call and a retry a snapshot starts. */
export const BREAK_ROOM_SNAPSHOT_RETRY_MS = 30_000;

/** Where the page says it is back online or shown again (the page's own
 * `window` and `document` unless a test passes stand-ins). */
export interface BreakRoomPageEvents {
  readonly window: Pick<EventTarget, 'addEventListener'>;
  readonly document: Pick<EventTarget, 'addEventListener'> & { readonly visibilityState: DocumentVisibilityState };
}

export interface BreakRoomPanelDeps {
  readonly fetchImpl?: BreakRoomFetch;
  readonly reducedMotion?: () => boolean;
  readonly storage?: StorageLike | null;
  readonly events?: BreakRoomPageEvents | null;
  readonly now?: () => number;
}

/** A failed call worth trying again: the answer may differ next time. */
class PassingFailure extends Error {}

export interface GiphyPick {
  readonly title: string;
  readonly credit: string;
  readonly pageUrl: string | null;
  readonly mp4Url: string | null;
  readonly gifUrl: string | null;
  readonly stillUrl: string | null;
}

export interface LessonExcerpt {
  readonly text: string;
  readonly hasMore: boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed === '' ? null : trimmed;
}

function giphyUrl(raw: unknown, pageOnly: boolean): string | null {
  const text = nonEmptyString(raw);
  if (text === null) return null;
  try {
    const url = new URL(text);
    if (url.protocol !== 'https:' || url.username !== '' || url.password !== '' || url.port !== '') return null;
    const host = url.hostname.toLowerCase();
    if (host !== 'giphy.com' && !host.endsWith('.giphy.com')) return null;
    // Media renditions live on media*.giphy.com; page links stay on giphy.com
    // (or www.giphy.com). Both are GIPHY-owned hosts.
    if (pageOnly && host.endsWith('.giphy.com') && !host.startsWith('www.')) return null;
    return url.toString();
  } catch {
    return null;
  }
}

/** How deep into GIPHY's ranking the day's GIF may sit. */
export const GIPHY_DAY_PLACES = 25;
/** Only what the card shows. Every rendition stays (no `bundle`): the
 * reduced-motion still is one of them. */
export const GIPHY_FIELDS = 'title,url,user,images';

/** The client-side GIPHY search URL for the daily minion GIF: exactly one
 * result, at the day's place in the top 25, so GIPHY picks it (the board
 * neither filters nor reorders GIPHY's results) and the answer is about
 * 10 KB instead of 237 KB for 25 results. */
export function giphySearchUrl(apiKey: string, day: string): string {
  const url = new URL(GIPHY_SEARCH_URL);
  url.searchParams.set('api_key', apiKey);
  url.searchParams.set('q', GIPHY_TAG);
  url.searchParams.set('limit', '1');
  url.searchParams.set('offset', String(stableDayIndex(day, GIPHY_DAY_PLACES)));
  url.searchParams.set('rating', GIPHY_RATING);
  url.searchParams.set('fields', GIPHY_FIELDS);
  return url.toString();
}

function stableDayIndex(day: string, count: number): number {
  let hash = 2166136261;
  for (const char of day) {
    hash ^= char.charCodeAt(0);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0) % count;
}

function parseGiphyObject(value: unknown): GiphyPick | null {
  if (!isRecord(value)) return null;
  const data = value;
  const images = isRecord(data.images) ? data.images : null;
  if (images === null) return null;
  const asset = (choices: readonly (readonly [string, string])[]): string | null => {
    for (const [rendition, property] of choices) {
      const entry = images[rendition];
      if (!isRecord(entry)) continue;
      const url = giphyUrl(entry[property], false);
      if (url !== null) return url;
    }
    return null;
  };
  const mp4Url = asset([
    ['fixed_height', 'mp4'],
    ['fixed_height_small', 'mp4'],
    ['fixed_width', 'mp4'],
    ['downsized_small', 'mp4'],
  ]);
  const gifUrl = asset([
    ['fixed_height', 'url'],
    ['fixed_width', 'url'],
    ['downsized', 'url'],
    ['original', 'url'],
  ]);
  const stillUrl = asset([
    ['fixed_height_still', 'url'],
    ['fixed_width_still', 'url'],
    ['downsized_still', 'url'],
    ['original_still', 'url'],
  ]);
  if (mp4Url === null && gifUrl === null && stillUrl === null) return null;
  const title = nonEmptyString(data.title) ?? 'GIPHY';
  const user = isRecord(data.user) ? nonEmptyString(data.user.display_name) ?? nonEmptyString(data.user.username) : null;
  const credit = user !== null && !title.toLowerCase().includes(user.toLowerCase()) ? `${title} · ${user}` : title;
  return {
    title,
    credit,
    pageUrl: giphyUrl(data.url, true),
    mp4Url,
    gifUrl,
    stillUrl,
  };
}

/** Validate a GIPHY search response and take its first usable GIF (the
 * call asks for one, already at the day's place, so GIPHY's order stands).
 * Fail closed on junk; the analytic URLs are not used (we only render the
 * GIF). */
export function parseGiphySearchResponse(body: unknown): GiphyPick | null {
  if (!isRecord(body) || !Array.isArray(body.data)) return null;
  for (const entry of body.data) {
    const pick = parseGiphyObject(entry);
    if (pick !== null) return pick;
  }
  return null;
}

/** A short one-sentence preview for the rail card; the full lesson stays
 * behind the disclosure when it is longer. Whitespace is normalized so
 * the card never inherits the source file's line breaks. */
export function lessonExcerpt(text: string): LessonExcerpt {
  const full = text.replace(/\s+/gu, ' ').trim();
  if (full.length <= 180) return { text: full, hasMore: false };
  const first = /^(.+?[.!?])(?:\s|$)/u.exec(full)?.[1] ?? full;
  if (first.length <= 200) return { text: first, hasMore: first.length < full.length };
  let cut = full.slice(0, 180);
  const space = cut.lastIndexOf(' ');
  if (space >= 80) cut = cut.slice(0, space);
  return { text: `${cut.trimEnd()}…`, hasMore: true };
}

/** Whether two snapshot blocks describe the same card; identical pushes
 * leave the DOM (and the fetched media) alone. Null means no card. */
export function sameBreakRoomView(left: BreakRoomView | null | undefined, right: BreakRoomView | null | undefined): boolean {
  const a = left ?? null;
  const b = right ?? null;
  if (a === b) return true;
  if (a === null || b === null) return false;
  if (a.date !== b.date || a.giphyApiKey !== b.giphyApiKey) return false;
  const lessonA: BreakRoomLessonView | null = a.lesson;
  const lessonB: BreakRoomLessonView | null = b.lesson;
  if (lessonA === null || lessonB === null) return lessonA === lessonB;
  return lessonA.chapter === lessonB.chapter &&
    lessonA.chapterTitle === lessonB.chapterTitle &&
    lessonA.slug === lessonB.slug &&
    lessonA.text === lessonB.text;
}

function pageEvents(): BreakRoomPageEvents | null {
  return typeof window === 'undefined' || typeof document === 'undefined' ? null : { window, document };
}

export class BreakRoomPanel {
  private readonly mount: HTMLElement;
  private readonly deps: BreakRoomPanelDeps;
  private view: BreakRoomView | null = null;
  private hasRendered = false;
  private collapsed = false;
  private mediaSlot: HTMLElement | null = null;
  private mediaStarted = false;
  /** Invalidates an in-flight GIPHY response when the card is rebuilt or
   * removed. */
  private generation = 0;
  /** This card's GIPHY calls so far, and whether the last one failed for a
   * passing reason (and none is in flight). */
  private attempts = 0;
  private retryable = false;
  private lastAttemptAt = 0;

  constructor(mount: HTMLElement, deps: BreakRoomPanelDeps = {}) {
    this.mount = mount;
    this.deps = deps;
    try {
      this.collapsed = deps.storage?.getItem(BREAK_ROOM_COLLAPSED_KEY) === '1';
    } catch {
      this.collapsed = false;
    }
    const events = deps.events === undefined ? pageEvents() : deps.events;
    if (events !== null) {
      events.window.addEventListener('online', () => this.retry(false));
      events.document.addEventListener('visibilitychange', () => {
        if (events.document.visibilityState === 'visible') this.retry(false);
      });
    }
  }

  render(view: BreakRoomView | null | undefined): void {
    const next = view ?? null;
    if (this.hasRendered && sameBreakRoomView(this.view, next)) {
      this.retry(true);
      return;
    }
    this.hasRendered = true;
    this.view = next;
    this.generation += 1;
    this.mediaSlot = null;
    this.mediaStarted = false;
    this.attempts = 0;
    this.retryable = false;
    this.mount.replaceChildren();
    if (next === null) return;
    if (next.lesson === null && next.giphyApiKey === null) return;
    const card = el('div', 'break-room__card');
    const head = el('button', 'break-room__toggle');
    head.type = 'button';
    head.setAttribute('aria-expanded', String(!this.collapsed));
    const title = el('span', 'break-room__title', '📖 Lesson of the day');
    const chevron = el('span', 'break-room__chevron', this.collapsed ? '▸' : '▾');
    chevron.setAttribute('aria-hidden', 'true');
    head.append(title, chevron);
    const body = el('div', 'break-room__body');
    body.hidden = this.collapsed;
    head.addEventListener('click', () => {
      this.collapsed = !this.collapsed;
      body.hidden = this.collapsed;
      head.setAttribute('aria-expanded', String(!this.collapsed));
      chevron.textContent = this.collapsed ? '▸' : '▾';
      this.saveCollapsed();
      if (!this.collapsed) {
        this.startMedia();
        this.retry(false);
      }
    });
    card.append(head, body);
    if (next.lesson !== null) body.append(this.lessonNode(next.lesson));
    if (next.giphyApiKey !== null) {
      const media = el('div', 'break-room__media');
      const frame = el('div', 'break-room__frame break-room__frame--wait');
      frame.append(el('span', 'break-room__wait', 'Fetching today’s minion…'));
      media.append(frame);
      this.mediaSlot = media;
      body.append(media);
    }
    this.mount.append(card);
    if (!this.collapsed) this.startMedia();
  }

  private lessonNode(lesson: BreakRoomLessonView): HTMLElement {
    const wrap = el('div', 'break-room__lesson-wrap');
    const { text, hasMore } = lessonExcerpt(lesson.text);
    const quote = el('p', 'break-room__lesson', `“${text}”`);
    wrap.append(quote);
    if (hasMore) {
      const details = el('details', 'break-room__more');
      details.append(el('summary', 'break-room__more-summary', 'Read the whole lesson'));
      details.append(el('p', 'break-room__more-text', lesson.text));
      wrap.append(details);
    }
    wrap.append(el('p', 'break-room__source', `Book of Lessons · ${lesson.chapterTitle}`));
    return wrap;
  }

  private saveCollapsed(): void {
    try {
      if (this.collapsed) this.deps.storage?.setItem(BREAK_ROOM_COLLAPSED_KEY, '1');
      else this.deps.storage?.removeItem(BREAK_ROOM_COLLAPSED_KEY);
    } catch {
      /* storage blocked/quota-full — collapse state is a convenience */
    }
  }

  private startMedia(): void {
    if (this.mediaStarted) return;
    this.mediaStarted = true;
    this.fetchMedia();
  }

  /** Try the call again after a passing failure: on a signal from the
   * page, or on a later snapshot no sooner than 30 s after the last try. */
  private retry(fromSnapshot: boolean): void {
    if (!this.retryable || this.collapsed || this.attempts >= BREAK_ROOM_GIF_ATTEMPTS) return;
    if (fromSnapshot && this.now() - this.lastAttemptAt < BREAK_ROOM_SNAPSHOT_RETRY_MS) return;
    this.fetchMedia();
  }

  private fetchMedia(): void {
    const view = this.view;
    const slot = this.mediaSlot;
    if (view === null || view.giphyApiKey === null || slot === null) return;
    this.attempts += 1;
    this.lastAttemptAt = this.now();
    this.retryable = false;
    const generation = this.generation;
    const failed = (error: unknown): void => {
      if (generation !== this.generation) return;
      this.retryable = error instanceof PassingFailure && this.attempts < BREAK_ROOM_GIF_ATTEMPTS;
      this.showMediaUnavailable(generation);
    };
    const fetchImpl: BreakRoomFetch = this.deps.fetchImpl ?? ((url, init) => fetch(url, init));
    let pending: Promise<Response>;
    try {
      pending = fetchImpl(giphySearchUrl(view.giphyApiKey, view.date), {
        headers: { accept: 'application/json' },
        referrerPolicy: 'no-referrer',
      });
    } catch {
      failed(new PassingFailure('GIPHY call could not start'));
      return;
    }
    void pending
      .catch((error: unknown) => {
        // fetch rejects only when the network failed: worth another try.
        throw new PassingFailure(String(error));
      })
      .then(async (response) => {
        if (response.status === 429 || response.status >= 500) throw new PassingFailure(`GIPHY HTTP ${response.status}`);
        if (!response.ok) throw new Error(`GIPHY HTTP ${response.status}`);
        const body: unknown = await response.json();
        return parseGiphySearchResponse(body);
      })
      .then((pick) => {
        if (generation !== this.generation) return;
        if (pick === null) failed(null);
        else this.showMedia(pick);
      })
      .catch(failed);
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  private showMediaUnavailable(generation: number): void {
    if (generation !== this.generation || this.mediaSlot === null) return;
    const message = this.view?.lesson === null ? 'GIPHY unavailable.' : 'GIPHY unavailable — lesson only.';
    this.mediaSlot.replaceChildren(el('p', 'break-room__note', message));
  }

  private showMedia(pick: GiphyPick): void {
    const slot = this.mediaSlot;
    if (slot === null) return;
    const reduced = this.reducedMotion();
    let media: HTMLElement | null = null;
    if (reduced && pick.stillUrl !== null) {
      media = el('img', 'break-room__gif');
      (media as HTMLImageElement).src = pick.stillUrl;
      (media as HTMLImageElement).alt = pick.title;
      (media as HTMLImageElement).loading = 'lazy';
    } else if (pick.mp4Url !== null) {
      const video = document.createElement('video');
      video.className = 'break-room__gif';
      video.autoplay = true;
      video.loop = true;
      video.muted = true;
      video.playsInline = true;
      video.preload = 'metadata';
      if (pick.stillUrl !== null) video.poster = pick.stillUrl;
      video.setAttribute('aria-label', pick.title);
      const source = document.createElement('source');
      source.src = pick.mp4Url;
      source.type = 'video/mp4';
      video.append(source);
      media = video;
    } else if (pick.gifUrl !== null) {
      media = el('img', 'break-room__gif');
      (media as HTMLImageElement).src = pick.gifUrl;
      (media as HTMLImageElement).alt = pick.title;
      (media as HTMLImageElement).loading = 'lazy';
    } else if (pick.stillUrl !== null) {
      media = el('img', 'break-room__gif');
      (media as HTMLImageElement).src = pick.stillUrl;
      (media as HTMLImageElement).alt = pick.title;
      (media as HTMLImageElement).loading = 'lazy';
    }
    const frame = el('div', 'break-room__frame');
    if (media !== null) frame.append(media);
    const foot = el('div', 'break-room__foot');
    const attribution = el('a', 'break-room__attribution', 'Powered by GIPHY');
    attribution.href = GIPHY_HOME_URL;
    attribution.target = '_blank';
    attribution.rel = 'noopener noreferrer';
    foot.append(attribution, el('span', 'break-room__dot', '·'));
    if (pick.pageUrl !== null) {
      const credit = el('a', 'break-room__credit', pick.credit);
      credit.href = pick.pageUrl;
      credit.target = '_blank';
      credit.rel = 'noopener noreferrer';
      credit.title = `${pick.title} on GIPHY`;
      foot.append(credit);
    } else {
      foot.append(el('span', 'break-room__credit', pick.credit));
    }
    slot.replaceChildren(frame, foot);
  }

  private reducedMotion(): boolean {
    if (this.deps.reducedMotion !== undefined) return this.deps.reducedMotion();
    return typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;
  }
}
