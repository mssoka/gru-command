/**
 * The chat's sense of time (owner pick 2026-12-03, "times + gap markers"):
 *
 * - a small clock time under every message, from the server's `at` stamp;
 * - the newest Gru reply also says "5 min ago", refreshed while it shows;
 * - a centred "Today" / "Yesterday" / "Mon 1 Dec" divider where the day
 *   changes, and a quiet "47 min later" divider after a long silence;
 * - service events carry their time too, seen when the band is expanded.
 *
 * A silence is a stretch in which nothing at all showed up in the chat:
 * tool work and notices count as activity, so a long tool run is not
 * "45 min later". A divider goes right before the first thing that broke
 * the silence, whether that is a message or a band of service events.
 *
 * Tapping a time (or hovering it) shows the full date to the second, and for
 * a reply that took a while, how long it took. Messages from before the
 * server stamped frames carry no time and get none of this: no guesses.
 *
 * ChatView owns the conversation DOM; this class only adds the time marks
 * beside it and keeps the little state they need.
 */

import { el } from './dom.js';
import {
  AGO_REFRESH_MS,
  GAP_DIVIDER_MS,
  formatAgo,
  formatClock,
  formatDay,
  formatFull,
  formatGap,
  formatSpan,
  localDayKey,
} from '../lib/chat-time.js';

export type StampRole = 'user' | 'gru';

/** Everything the timeline remembers; ChatView parks it across a pending
 * New chat and puts it back if the reset fails. */
export interface TimelineState {
  /** The stamp of the last stamped frame, in arrival order (not the
   * largest: a server clock stepped back must not date later replies by
   * the stale maximum). */
  readonly latestAt: number | null;
  /** When something last showed up in the chat (a message, a service
   * event): the end of the current silence so far. */
  readonly lastActivityAt: number | null;
  /** The day under the last divider decision. Only `mark` moves it: a tool
   * run or reply that crosses midnight must not carry the reader into the
   * new day without a "Today" above the next thing shown. */
  readonly shownDay: string | null;
  /** The newest Gru reply's stamp: the only one that says "5 min ago". */
  readonly newestReply: NewestReply | null;
}

interface NewestReply {
  readonly at: number;
  readonly ago: HTMLElement;
}

const EMPTY: TimelineState = { latestAt: null, lastActivityAt: null, shownDay: null, newestReply: null };

export class ChatTimeline {
  private state: TimelineState = EMPTY;
  private readonly stamps = new WeakMap<HTMLElement, HTMLElement>();
  /** Nodes already checked for a divider before them. */
  private readonly marked = new WeakSet<HTMLElement>();
  /** The one stamp in the tab order (the newest): a long history must not
   * cost a keyboard user one tab stop per message. */
  private focusable: HTMLElement | null = null;
  /** Re-words "5 min ago" and day names while stamped history shows. */
  private ticker: ReturnType<typeof setInterval> | null = null;

  constructor(
    private readonly log: HTMLElement,
    private readonly now: () => number = Date.now,
  ) {}

  /** The last stamp seen (a reply with no stamp of its own is dated by it). */
  get latest(): number | null {
    return this.state.latestAt;
  }

  /** A stamped frame arrived. */
  observe(at: number | null): void {
    if (at !== null) this.state = { ...this.state, latestAt: at };
  }

  /** Would something shown at `at` open a new day or end a silence?
   * `busy` (a tool is running) rules out a silence, not a new day. */
  breaks(at: number, busy = false): boolean {
    return this.dividerFor(at, busy) !== null;
  }

  /** Something showed up at `at`, starting with `node`: put a day or gap
   * divider right before it when it opens a new day or ends a silence. */
  mark(node: HTMLElement, at: number, busy = false): void {
    const divider = this.dividerFor(at, busy);
    if (divider !== null) node.before(divider);
    this.marked.add(node);
    this.state = { ...this.state, shownDay: localDayKey(at) };
    this.touch(at);
  }

  /** Whether `mark` already ran for this node. */
  isMarked(node: HTMLElement): boolean {
    return this.marked.has(node);
  }

  /** Something showed up at `at` that continues what is already marked (a
   * line joining an open band, a reply finishing, a tool ending). */
  touch(at: number): void {
    this.state = { ...this.state, lastActivityAt: at };
    this.ensureTicker();
  }

  /** Whether a bubble already shows its time (a status update must not
   * mark it twice). */
  hasStamp(bubble: HTMLElement): boolean {
    return this.stamps.has(bubble);
  }

  /** Put the time under a message bubble. `startedAt` is when a reply
   * began; one that took a minute or more says how long in its full form. */
  stamp(bubble: HTMLElement, role: StampRole, at: number, startedAt: number | null = null): void {
    this.stamps.get(bubble)?.remove();
    const full = startedAt !== null && at - startedAt >= 60_000
      ? `${formatFull(at)} · took ${formatSpan(at - startedAt)}`
      : formatFull(at);
    // A plain button that swaps its own words: the full form is also its
    // description (title), so no toggle state is announced.
    const stamp = el('button', `msg-stamp msg-stamp--${role}`);
    stamp.type = 'button';
    stamp.title = full;
    const clock = el('time', 'msg-stamp__clock', formatClock(at));
    clock.setAttribute('datetime', new Date(at).toISOString());
    stamp.append(clock);
    stamp.addEventListener('click', () => {
      const open = stamp.classList.toggle('msg-stamp--open');
      clock.textContent = open ? full : formatClock(at);
    });
    stamp.addEventListener('keydown', (event) => this.stepFocus(stamp, event));
    bubble.after(stamp);
    this.stamps.set(bubble, stamp);
    this.makeFocusable(stamp);
    if (role === 'gru') {
      // Only a Gru reply can be the newest one that says "5 min ago".
      const ago = el('span', 'msg-stamp__ago');
      ago.hidden = true;
      stamp.append(ago);
      this.promoteNewest(at, ago);
    }
    this.ensureTicker();
  }

  /** A service event (tool line, notice, error) shows its time at its end. */
  stampService(line: HTMLElement, at: number): void {
    line.dataset.time = formatClock(at);
    line.title = formatFull(at);
  }

  /** Park the state (pending New chat) and start clean. */
  detach(): TimelineState {
    const parked = this.state;
    this.state = EMPTY;
    return parked;
  }

  /** A failed New chat put the old conversation back in front of anything
   * shown since. Keep the later of the two states, then tidy what the two
   * runs disagree on: the pending view opened with its own day divider, and
   * each run had its own newest reply. */
  restore(prior: TimelineState): void {
    const current = this.state;
    const later = (a: number | null, b: number | null): number | null =>
      a === null ? b : b === null ? a : Math.max(a, b);
    const newestReply =
      current.newestReply !== null && current.newestReply.ago.isConnected ? current.newestReply : prior.newestReply;
    for (const reply of [prior.newestReply, current.newestReply]) {
      if (reply !== null && reply !== newestReply) {
        reply.ago.textContent = '';
        reply.ago.hidden = true;
      }
    }
    this.state = {
      latestAt: current.latestAt ?? prior.latestAt,
      lastActivityAt: later(prior.lastActivityAt, current.lastActivityAt),
      shownDay: current.shownDay ?? prior.shownDay,
      newestReply,
    };
    // The pending view opened on its own day divider. Where that repeats
    // the day it now follows, it becomes the gap divider a reload would
    // show (or nothing, after a short pause).
    let previousDay: string | undefined;
    for (const day of this.log.querySelectorAll<HTMLElement>('.chat-divider--day')) {
      if (day.dataset.day !== previousDay) {
        previousDay = day.dataset.day;
        continue;
      }
      const at = Number(day.dataset.at);
      const gap = prior.lastActivityAt === null ? 0 : at - prior.lastActivityAt;
      if (gap >= GAP_DIVIDER_MS) day.replaceWith(divider('chat-divider chat-divider--gap', formatGap(gap)));
      else day.remove();
    }
    this.refresh();
  }

  /** The conversation was cleared (fresh replay). */
  reset(): void {
    this.state = EMPTY;
    this.focusable = null;
    if (this.ticker !== null) clearInterval(this.ticker);
    this.ticker = null;
  }

  /** Re-word the relative bits: "5 min ago", and "Today" turning into
   * "Yesterday" after midnight on a tab left open. */
  refresh(): void {
    this.refreshAgo();
    const now = this.now();
    for (const day of this.log.querySelectorAll<HTMLElement>('.chat-divider--day')) {
      const at = Number(day.dataset.at);
      const label = day.firstElementChild;
      if (label !== null && Number.isFinite(at)) label.textContent = formatDay(at, now);
    }
  }

  private dividerFor(at: number, busy: boolean): HTMLElement | null {
    const { lastActivityAt, shownDay } = this.state;
    if (shownDay === null || localDayKey(at) !== shownDay) return this.dayDivider(at);
    if (!busy && lastActivityAt !== null && at - lastActivityAt >= GAP_DIVIDER_MS) {
      return divider('chat-divider chat-divider--gap', formatGap(at - lastActivityAt));
    }
    return null;
  }

  /** One time at a time is in the tab order; the arrow keys walk the rest. */
  private makeFocusable(stamp: HTMLElement): void {
    if (this.focusable !== null && this.focusable !== stamp) this.focusable.tabIndex = -1;
    stamp.tabIndex = 0;
    this.focusable = stamp;
  }

  private stepFocus(from: HTMLElement, event: KeyboardEvent): void {
    if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
    const all = [...this.log.querySelectorAll<HTMLElement>('.msg-stamp')];
    const next = all[all.indexOf(from) + (event.key === 'ArrowUp' ? -1 : 1)];
    if (next === undefined) return;
    event.preventDefault();
    this.makeFocusable(next);
    next.focus();
  }

  /** Only the newest reply's "5 min ago" (cheap: runs per reply on replay). */
  private refreshAgo(): void {
    const newest = this.state.newestReply;
    if (newest === null) return;
    const ago = formatAgo(newest.at, this.now());
    newest.ago.textContent = ago === null ? '' : ` · ${ago}`;
    newest.ago.hidden = ago === null;
  }

  private promoteNewest(at: number, ago: HTMLElement): void {
    const previous = this.state.newestReply;
    if (previous !== null) {
      previous.ago.textContent = '';
      previous.ago.hidden = true;
    }
    this.state = { ...this.state, newestReply: { at, ago } };
    this.refreshAgo();
  }

  private ensureTicker(): void {
    this.ticker ??= setInterval(() => this.refresh(), AGO_REFRESH_MS);
  }

  private dayDivider(at: number): HTMLElement {
    const node = divider('chat-divider chat-divider--day', formatDay(at, this.now()));
    node.dataset.at = String(at);
    node.dataset.day = localDayKey(at);
    return node;
  }
}

/** A divider is plain text between two rules (no separator role: a
 * separator's children are presentational, so its words would go unread). */
function divider(className: string, text: string): HTMLElement {
  const node = el('div', className);
  node.append(el('span', 'chat-divider__label', text));
  return node;
}
