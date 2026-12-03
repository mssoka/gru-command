/**
 * The chat's sense of time (owner pick 2026-12-03, "times + gap markers"):
 *
 * - a small clock time under every message, from the server's `at` stamp;
 * - the newest Gru reply also says "5 min ago", refreshed while it shows;
 * - a centred "Today" / "Yesterday" / "Mon 1 Dec" divider where the day
 *   changes, and a quiet "47 min later" divider after a long silence;
 * - service events carry their time too, seen when the band is expanded.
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
  /** The newest server stamp seen on any frame. */
  readonly latestAt: number | null;
  /** When the previous message was written, and its local day. */
  readonly lastMessageAt: number | null;
  readonly lastDay: string | null;
  /** The newest Gru reply's stamp: the only one that says "5 min ago". */
  readonly newestReply: NewestReply | null;
}

interface NewestReply {
  readonly at: number;
  readonly ago: HTMLElement;
}

const EMPTY: TimelineState = { latestAt: null, lastMessageAt: null, lastDay: null, newestReply: null };

export class ChatTimeline {
  private state: TimelineState = EMPTY;
  private readonly stamps = new WeakMap<HTMLElement, HTMLElement>();
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(
    private readonly log: HTMLElement,
    private readonly now: () => number = Date.now,
  ) {}

  /** The newest stamp seen so far (a reply with no stamp of its own is
   * dated by it). */
  get latest(): number | null {
    return this.state.latestAt;
  }

  /** Every stamped frame moves the clock forward (never back). */
  observe(at: number | null): void {
    if (at === null) return;
    const { latestAt } = this.state;
    if (latestAt === null || at > latestAt) this.state = { ...this.state, latestAt: at };
  }

  /** A message just appeared at `at`: put a day or gap divider before it
   * when it opens a new day or follows a long silence. */
  markBefore(node: HTMLElement, at: number): void {
    const day = localDayKey(at);
    const { lastDay, lastMessageAt } = this.state;
    if (day !== lastDay) {
      node.before(this.dayDivider(at));
    } else if (lastMessageAt !== null && at - lastMessageAt >= GAP_DIVIDER_MS) {
      node.before(divider('chat-divider chat-divider--gap', formatGap(at - lastMessageAt)));
    }
    this.settle(at);
  }

  /** The time a message counts from for the next gap (a reply counts from
   * when it finished, not when it started). */
  settle(at: number): void {
    const { lastMessageAt } = this.state;
    if (lastMessageAt !== null && at < lastMessageAt) return;
    this.state = { ...this.state, lastMessageAt: at, lastDay: localDayKey(at) };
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
    const stamp = el('button', `msg-stamp msg-stamp--${role}`);
    stamp.type = 'button';
    stamp.title = full;
    stamp.setAttribute('aria-expanded', 'false');
    const clock = el('time', 'msg-stamp__clock', formatClock(at));
    clock.setAttribute('datetime', new Date(at).toISOString());
    stamp.append(clock);
    stamp.addEventListener('click', () => {
      const open = stamp.getAttribute('aria-expanded') !== 'true';
      stamp.setAttribute('aria-expanded', String(open));
      clock.textContent = open ? full : formatClock(at);
    });
    bubble.after(stamp);
    this.stamps.set(bubble, stamp);
    if (role === 'gru') {
      // Only a Gru reply can be the newest one that says "5 min ago".
      const ago = el('span', 'msg-stamp__ago');
      ago.hidden = true;
      stamp.append(ago);
      this.promoteNewest(at, ago);
    }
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

  /** A failed New chat puts the old conversation back in front of anything
   * shown since: keep whichever of the two is later, field by field. */
  restore(prior: TimelineState): void {
    const later = (a: number | null, b: number | null): number | null =>
      a === null ? b : b === null ? a : Math.max(a, b);
    const current = this.state;
    const lastMessageAt = later(prior.lastMessageAt, current.lastMessageAt);
    const newestReply =
      current.newestReply !== null && current.newestReply.ago.isConnected ? current.newestReply : prior.newestReply;
    this.state = {
      latestAt: later(prior.latestAt, current.latestAt),
      lastMessageAt,
      lastDay: lastMessageAt === current.lastMessageAt && current.lastDay !== null ? current.lastDay : prior.lastDay,
      newestReply,
    };
    this.refresh();
  }

  /** The conversation was cleared (fresh replay). */
  reset(): void {
    this.state = EMPTY;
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
    if (previous !== null && previous.ago.isConnected && previous.at > at) return;
    if (previous !== null) {
      previous.ago.textContent = '';
      previous.ago.hidden = true;
    }
    this.state = { ...this.state, newestReply: { at, ago } };
    this.refreshAgo();
    this.timer ??= setInterval(() => this.refresh(), AGO_REFRESH_MS);
  }

  private dayDivider(at: number): HTMLElement {
    const node = divider('chat-divider chat-divider--day', formatDay(at, this.now()));
    node.dataset.at = String(at);
    return node;
  }
}

function divider(className: string, text: string): HTMLElement {
  const node = el('div', className);
  node.setAttribute('role', 'separator');
  node.append(el('span', 'chat-divider__label', text));
  return node;
}
