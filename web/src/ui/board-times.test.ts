// @vitest-environment happy-dom

/**
 * Board times of day read exactly like the chat's (owner, 2026-12-03:
 * "match the board card times to the chat format too"). A US reader sees
 * "9:05 AM" under a chat message, so a card about the same moment must not
 * say "09:05 AM".
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BoardSnapshot, DecisionStatusView } from '../lib/board-protocol.js';
import { formatClock } from '../lib/chat-time.js';
import { BoardView } from './board.js';
import { DecisionStatusCard } from './decisions-status.js';

/** 09:05 local: a morning hour is where a padded "09" would show. */
const MORNING = new Date(2026, 11, 1, 9, 5).toISOString();

function decisions(checkedAt: string | null): DecisionStatusView {
  return {
    enabled: true,
    status: 'ready',
    reason: null,
    model: '~typesafe/jev-latest',
    endpoint: 'https://openrouter.ai/api/alpha/decisions',
    credentialPresent: true,
    credentialSource: 'file',
    checkedAt,
    incarnation: 'board-times-test',
    generation: 1,
  };
}

function snapshot(): BoardSnapshot {
  return {
    repos: [],
    agents: [],
    notifications: [{
      id: 'n1',
      ts: MORNING,
      kind: 'test.notice',
      routing: 'action-required',
      severity: 'error',
      title: 'Render needs you',
      detail: 'The hero image render is waiting on a decision.',
      agentId: null,
      shownAt: null,
      ackedAt: null,
      resolvedAt: null,
      resolvedBy: null,
    }],
    decisions: decisions(null),
    unackedActionRequired: 1,
    unackedNeedsOwner: 0,
    wakes: { count: 1, lastAt: MORNING },
  };
}

describe('board times of day', () => {
  let locale: ReturnType<typeof vi.spyOn> | null = null;

  beforeAll(() => {
    // Read as a US reader, whatever this machine's own locale is: the old
    // board clock padded the hour ("09:05 AM"), the chat's does not.
    const resolved = Intl.DateTimeFormat.prototype.resolvedOptions;
    locale = vi.spyOn(Intl.DateTimeFormat.prototype, 'resolvedOptions').mockImplementation(function (
      this: Intl.DateTimeFormat,
    ) {
      return { ...resolved.call(this), locale: 'en-US' };
    });
  });

  afterAll(() => locale?.mockRestore());

  beforeEach(() => {
    document.body.innerHTML = `
      <div id="command-health" hidden>
        <span id="command-health-summary"></span>
        <span id="command-health-parts"></span>
        <span id="board-decisions"></span>
        <span id="board-wakes" hidden></span>
      </div>
      <div id="board-kpis" hidden></div>
      <nav id="board-nav" hidden></nav>
      <section id="board-owner" hidden></section>
      <div id="board-jobs"></div>
      <div id="board-agents"></div>
      <section id="board-repos" data-rail-panel="agents"></section><section id="board-break-room" data-rail-panel="agents"></section>
      <span id="rail-agents-count">0</span>
      <button id="notification-bell"><span id="notification-badge">0</span></button>
      <div id="notification-panel"><div id="notification-list"></div></div>
      <span id="decisions-stamp"></span>
      <p id="decisions-summary"></p>
      <div id="decisions-meta"></div>
      <div id="decisions-setup"></div>
      <button id="decisions-recheck"></button>
    `;
  });

  it('a card, the wakes chip and the Jev check write the time the way the chat does', () => {
    const chat = formatClock(Date.parse(MORNING));
    expect(chat).toMatch(/^9:05\sAM$/u);

    const view = new BoardView(() => {});
    view.render(snapshot());
    const card = document.querySelector<HTMLElement>('[data-notification-id="n1"]')!;
    expect(card.querySelector('.board-notification__meta')?.textContent).toMatch(new RegExp(`^${chat} · `, 'u'));
    expect(document.querySelector<HTMLElement>('#board-wakes')!.title).toContain(`last ${chat}.`);

    const jev = new DecisionStatusCard(() => null);
    jev.render(decisions(MORNING));
    expect(document.querySelector('#decisions-meta')?.textContent).toMatch(new RegExp(` · checked ${chat}$`, 'u'));
  });

  it('a stamp that is not a time shows a dash, never "Invalid Date"', () => {
    const jev = new DecisionStatusCard(() => null);
    jev.render(decisions('not a time'));
    expect(document.querySelector('#decisions-meta')?.textContent).toMatch(/ · checked —$/u);
  });
});
